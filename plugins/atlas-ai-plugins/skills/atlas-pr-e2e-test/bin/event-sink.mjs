#!/usr/bin/env node
// A local endpoint that accepts every POST at once with 200, for the Durable lifecycle notifications
// a Functions app sends to Event Grid (host.json notifications.eventGrid). A dead address makes each
// publish wait for the HTTP timeout and retry, which holds every orchestration ~100 s; the DEV topic
// would reach its subscribers. Each request is logged as one line, so the run can show it.
//
//   node event-sink.mjs <port>      (started through local.mjs: --url http://127.0.0.1:<port>/)
import http from 'node:http';

const port = Number(process.argv[2]);
if (!port) {
  console.error('usage: event-sink.mjs <port>');
  process.exit(2);
}
http.createServer((req, res) => {
  let body = ''; // whole: a local loopback sink, and a batch of notifications must still parse
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    let summary = '';
    try {
      const events = [].concat(JSON.parse(body));
      summary = events.map((e) => `${e.eventType ?? e.type ?? '?'} ${e.subject ?? ''}`.trim()).join(', ');
    } catch { summary = `${body.length} bytes`; }
    console.log(`${new Date().toISOString()} ${req.method} ${req.url} ${summary}`);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
}).listen(port, '127.0.0.1', () => console.log(`event sink listening on http://127.0.0.1:${port}/`));
