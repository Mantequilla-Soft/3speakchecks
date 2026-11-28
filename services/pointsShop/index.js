/**
 * The points shop items the checker fulfils, by the `item` name the points server
 * sends to PUT /points/grant (routes/pointsGrant.js). See common.js for the shape
 * of an item.
 */
module.exports = new Map([
    ['publishslot', require('./publishSlot')],
    ['story48', require('./story48')],
    ['storyfreeze', require('./storyFreeze')],
    ['spotlight', require('./spotlight')],
    ['adcredit', require('./adCredit')],
    ['premierefront', require('./premiereFront')],
    ['encode', require('./encode')],
]);
