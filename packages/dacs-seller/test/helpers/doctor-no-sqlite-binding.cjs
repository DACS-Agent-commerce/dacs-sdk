// Unshipped preload: the process has no native SQLite binding. Loading better-sqlite3's addon locator throws, as on a Node whose
// prebuilt binary is missing, so a store open fails while every other module loads.
const Module = require('node:module');

const load = Module._load;
Module._load = function loadWithoutSqliteBinding(request, ...rest) {
  if (request === 'bindings') throw new Error('TEST no native SQLite binding');
  return load.call(this, request, ...rest);
};
