/**
 * Runs in every test file after the framework is installed.
 *
 * The app logs freely (payout runs, sync workers). That output is noise in a test
 * run, so console.log/info/debug are silenced; warnings and errors still print.
 * DEBUG_TESTS=1 brings everything back.
 */
if (!process.env.DEBUG_TESTS) {
  const quiet = () => {};
  console.log = quiet;
  console.info = quiet;
  console.debug = quiet;
}

/**
 * Points are for Hive accounts only (services/points/accounts.js), so nearly
 * every points test reads Hive. Unless a test brings its own client
 * (setHiveClient), every name is an account and nothing goes to the network.
 */
jest.mock('../../services/points/hive', () => {
  const everyone = { database: { getAccounts: async (names) => names.map((name) => ({ name })) } };
  let client = everyone;
  return { hiveClient: () => client, setHiveClient: (next) => { client = next || everyone; } };
});
