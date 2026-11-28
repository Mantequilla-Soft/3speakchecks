/**
 * Every points shop item, registered with services/points/shop.js by requiring
 * this file once (the routes and the writer's sweep do).
 */
require('./shopLive');
require('./shopAccount');
require('./shopChecker');

module.exports = require('./shop');
