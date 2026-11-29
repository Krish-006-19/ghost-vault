'use strict';

const Database = require('better-sqlite3');
const db = new Database(':memory:');

try {
  const result = db.prepare('SELECT 1 AS ok').get();
  if (!result || result.ok !== 1) {
    throw new Error('SQLite returned an unexpected result.');
  }
  console.log('SQLite native binding loaded successfully:', result);
} finally {
  db.close();
}
