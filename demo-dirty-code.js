// demo-dirty-code.js — EcoLint demonstration file.
//
// Open this in VS Code and drive every active rule end to end:
//   1. Command palette / dashboard: 🔍 Scan Green Code   -> all patterns below light up in Problems.
//   2. Dashboard: 👁️ Preview Green Code                 -> see exactly what auto-fix would write (diff view).
//   3. Dashboard: ⚡ Auto-Fix Green Code                 -> apply the whole fix plan in one shot.
//
// This file is not meant to be executed — it is 100% lint material.

import _ from 'lodash';                                   // full-lodash-import

var userId = 42;                                          // var-declaration
var online = true;                                        // var-declaration

setInterval(pollServer, 200);                             // fast-interval

async function pollServer() {
  const rows = await db.query('SELECT * FROM status');    // select-star
}

async function loadFlags() {
  for (const flagId of flagIds) {
    await fetch(`/flags/${flagId}`);                      // call-in-loop (batch tip above)
    console.log('checking', flagId);                     // log-in-loop (commented out by auto-fix)
  }
}

async function loadOrders() {
  while (ordersPending) {
    const rows = await db.query('SELECT * FROM orders LIMIT 5'); // call-in-loop (fixes both the call and wildcard on one line)
    console.log(rows.length);                             // log-in-loop
  }
}

for (const item of items) {
  console.log('processing', item.id);                    // log-in-loop
}

while (queueBusy()) {
  console.log('poll tick');                               // log-in-loop
}

ids.map(function (id) {
  console.log('mapping', id);                             // log-in-loop (inside .map callback)
});

items.forEach(function (item) {
  print('forEach tick', item);                            // log-in-loop (print variant)
});

names.map((name) => console.log(name));                  // log-in-loop (warn-only: cannot comment out a shared line)

for (const url of webhookUrls)
  await fetch(builder.url(url));                          // call-in-loop (statement-body loop, batch tip above)

const parsed = results.map(function (row) {
  return JSON.parse(row.blob);                             // json-in-loop (hoisting tip above)
});

rows.forEach(function (row) {
  const report = JSON.stringify(row);                     // json-in-loop
  console.log(report);                                     // log-in-loop
});

for (let i = 0; i < results.length; i++) {                // uncached-length (cached const hoisted above)
  process(results[i]);
}

for (var i = 0; i < 10; i++) {                            // var-declaration
  console.log('tick', i);                                 // log-in-loop
}

/*
   --- Python side of the demo: the Python-language rules ---
   (kept in a block comment so this stays a .js file; drop these
   into a demo.py to scan them natively with the same rules)

import numpy as np
import pandas as pd
time.sleep(0.05)
for payload in payloads:
    print(payload)
    payload_count = len(payloads)
    frames = payload.items()
*/
