const { MongoClient, ReadPreference } = require('mongodb');
const { MONGODB_URI, DATABASE_NAME, SOCIAL_LINKS_COLLECTION, UNVERIFIED_TTL_DAYS } = require('./config');
const dbRouting = require('./dbRouting');
const searchWeights = require('../config/search-weights.json');

// Social-link verifier indexes (merged from mantequilla-social-verifier):
// one row per (hive_username, platform, canonical platform_username), a
// duplicate-claim lookup, and a config-driven TTL on unverified rows.
async function ensureSocialLinkIndexes(database) {
    const coll = database.collection(SOCIAL_LINKS_COLLECTION);
    const expireAfterSeconds = UNVERIFIED_TTL_DAYS * 24 * 60 * 60;
    try {
        await coll.createIndex(
            { hive_username: 1, platform: 1, platform_username: 1 },
            { unique: true, name: 'social_link_unique' },
        );
        await coll.createIndex(
            { platform: 1, platform_username: 1, verified: 1 },
            { name: 'social_link_platform_verified' },
        );
        const idxs = await coll.indexes();
        const ttl = idxs.find(i => i.name === 'social_link_unverified_ttl');
        if (ttl && ttl.expireAfterSeconds !== expireAfterSeconds) {
            await coll.dropIndex('social_link_unverified_ttl');
        }
        await coll.createIndex(
            { first_seen: 1 },
            { name: 'social_link_unverified_ttl', expireAfterSeconds, partialFilterExpression: { verified: false } },
        );
    } catch (err) {
        console.error('Failed to ensure social-link indexes:', err.message);
    }
}

let db;
let mongoClient;
// With MONGO_READ_TAGS set: the Db handed out by getDb() (public GET reads go to the
// tagged mirror, see utils/dbRouting.js) and the read preference that selects it.
let routedDb;
let mirrorPref = null;
// The background index builds started by connectToMongo, so closeMongo can let
// them finish instead of cutting them off mid-build.
let indexBuilds = Promise.resolve();

async function ensureTextIndex(collectionName, config) {
    const col = db.collection(collectionName);
    const fields = {};
    const weights = {};
    for (const [field, weight] of Object.entries(config.fields)) {
        fields[field] = 'text';
        weights[field] = weight;
    }
    const opts = { name: config.indexName, weights };
    if (config.languageOverride) opts.language_override = config.languageOverride;

    try {
        await col.createIndex(fields, opts);
    } catch (err) {
        if (err.codeName === 'IndexOptionsConflict' || err.code === 85) {
            console.log(`Recreating text index on ${collectionName}...`);
            // Drop any existing text index (only one allowed per collection)
            const indexes = await col.indexes();
            for (const idx of indexes) {
                if (idx.textIndexVersion) {
                    await col.dropIndex(idx.name);
                    break;
                }
            }
            await col.createIndex(fields, opts);
        } else {
            throw err;
        }
    }
}

async function connectToMongo() {
    try {
        // Cap the pool (was the driver default of 100). The shared Mongo was
        // hitting its connection limit — 100 here + the retention worker's client
        // was tipping it into ECONNREFUSED. 75 is ample for this feed API and
        // leaves headroom for the other services on the same Mongo.
        const client = new MongoClient(MONGODB_URI, {
            maxPoolSize: parseInt(process.env.MONGO_MAX_POOL_SIZE, 10) || 75,
            minPoolSize: 0,
            waitQueueTimeoutMS: 20000,
        });
        await client.connect();
        mongoClient = client;
        db = client.db(DATABASE_NAME);
        console.log('Connected to MongoDB successfully');

        const readTags = dbRouting.parseReadTags(process.env.MONGO_READ_TAGS);
        if (readTags) {
            const maxStalenessSeconds = dbRouting.maxStalenessSeconds(process.env.MONGO_READ_MAX_STALENESS_S);
            mirrorPref = new ReadPreference('secondaryPreferred', [readTags], { maxStalenessSeconds });
            routedDb = dbRouting.routeDb(db, client.db(DATABASE_NAME, { readPreference: mirrorPref }));
            dbRouting.setActive(true);
            console.log(`[db] public GET reads from the member tagged ${JSON.stringify(readTags)} while it is up and at most ${maxStalenessSeconds}s behind, else the primary`);
        } else if (process.env.MONGO_READ_TAGS) {
            console.warn('[db] MONGO_READ_TAGS is not "key:value[,key:value]", every read goes to the primary');
        }

        // Create text indexes for search (non-blocking — may take a while on large collections)
        const textIndexes = Promise.all(
            Object.values(searchWeights).map(config =>
                ensureTextIndex(config.collection, config)
            )
        ).then(() => console.log('Text search indexes ensured'))
          .catch(err => console.error('Text index creation failed:', err.message));

        const socialIndexes = ensureSocialLinkIndexes(db)
            .then(() => console.log('Social-link indexes ensured'))
            .catch(err => console.error('Social-link index creation failed:', err.message));

        // Indexes for the ranking / feed-personalization lookups (2026-07-09).
        // Without these the interest-boost (subtitles-tags $or), retention
        // aggregation and heatmap reads were COLLECTION SCANS on every feed request
        // — heavy on the shared Mongo. Idempotent + background builds.
        const rankingIndexes = (async () => {
            const wanted = [
                ['subtitles-tags', { author: 1, permlink: 1 }],
                ['view-durations', { owner: 1, permlink: 1 }],
                ['view-durations', { updatedAt: 1 }],
                ['view-heatmaps', { owner: 1, permlink: 1 }],
                ['video-retention', { runAt: 1 }],
                // Per-user feed suppression ("not interested" / hidden creators):
                // read on every personalized feed request.
                ['user-hidden-videos', { username: 1 }],
                ['user-hidden-creators', { username: 1 }],
                // Viewer-supplied tags — tallied per video via author+permlink.
                ['viewer-tags', { author: 1, permlink: 1 }],
                // Hidden (moderation-visibility) creators — loaded as a cached set
                // and consulted by every feed/search/leaderboard read.
                ['contentcreators', { hidden: 1 }],
                // Live-stream leaderboard foundation (see routes/streamStats.js) —
                // aggregated per host later. stream-stats._id is streamId (auto-indexed).
                ['stream-stats', { host: 1 }],
                ['stream-boosts', { streamId: 1 }],
                ['stream-boosts', { host: 1 }],
                ['stream-boosts', { sender: 1 }],
                // Community "Top" (routes/feeds.js /community/:id/top): all-time
                // most-viewed in a community scanned ~123k legacy videos without it.
                ['videos', { community: 1, views: -1 }],
                // 24h stories (routes/stories.js): streaks read every story of the
                // last 60 days. Partial: only the few rows that ever were a story.
                ['embed-video', { story_posted_at: 1 }, { partialFilterExpression: { story_posted_at: { $exists: true } } }],
                // Uploads hidden from feeds, taken off the upload boards (utils/hiddenUploads.js).
                // Partial: only the few hidden rows; without it the legacy read scans ~390k docs.
                ['embed-video', { hiddenFromFeed: 1 }, { partialFilterExpression: { hiddenFromFeed: true } }],
                ['videos', { hiddenFromFeed: 1 }, { partialFilterExpression: { hiddenFromFeed: true } }],
            ];
            for (const [coll, key, opts] of wanted) {
                try { await db.collection(coll).createIndex(key, { background: true, ...opts }); }
                catch (e) { console.warn(`[idx] ${coll} ${JSON.stringify(key)}: ${e.message}`); }
            }
            console.log('Ranking/feed indexes ensured');
        })().catch(() => {});
        // Channel memberships (utils/memberships.js), only once the feature is on.
        const memberships = require('./memberships');
        const membershipIndexes = memberships.membershipsEnabled()
            ? memberships.ensureMembershipIndexes(db).catch((e) => console.warn('[memberships] indexes:', e.message))
            : Promise.resolve();
        indexBuilds = Promise.allSettled([textIndexes, socialIndexes, rankingIndexes, membershipIndexes]);
    } catch (error) {
        console.error('Failed to connect to MongoDB:', error);
        process.exit(1);
    }
}

function getDb() {
    return routedDb || db;
}

/** The read preference of the mirror (MONGO_READ_TAGS), or null when there is none. */
function mirrorReadPreference() {
    return mirrorPref;
}

function getLinksCollection() {
    return getDb().collection(SOCIAL_LINKS_COLLECTION);
}

// Close the connection opened by connectToMongo, after the background index builds
// it started have settled. For a graceful shutdown and for the tests.
async function closeMongo() {
    await indexBuilds;
    if (mongoClient) await mongoClient.close();
    mongoClient = undefined;
    db = undefined;
    routedDb = undefined;
    mirrorPref = null;
    dbRouting.setActive(false);
}

module.exports = { connectToMongo, closeMongo, getDb, mirrorReadPreference, getLinksCollection };
