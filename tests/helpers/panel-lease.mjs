import { createConnection } from 'node:net';
import { once } from 'node:events';
import { endpoint } from '../../dist/panel/endpoint.js';
import { stripAnsi } from '../../dist/render/colors.js';

// Capture writes from the real observer. A delta frame only contains the
// changed rows, so match the updated text after each key.
export async function currentPanel(channel, main, until, columns = 128, rows = 24) {
  const socket = createConnection(endpoint(channel));
  let buffer = '', history = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => { buffer += chunk; history += chunk; });
  const send = (...request) => { buffer = ''; socket.write(JSON.stringify(request) + '\n'); };
  await once(socket, 'connect');
  send('current', main, columns, rows);
  return {
    transcript: () => stripAnsi(history),
    key: input => send('input', input),
    see: pattern => until(() => pattern.test(stripAnsi(buffer)), 'missing panel text ' + pattern),
    close: () => socket.destroy(),
  };
}
