// Opens the live channel as a workspace would and prints what arrives: signs
// in with $SALES (or $TOKEN), selects an item, and watches its project.
//
//   npm run live -- [projectId] [itemId]
const [projectId = 'P-24117', itemId = 'DRV-02'] = process.argv.slice(2);
const token = process.env.TOKEN ?? process.env.SALES;
const base = process.env.SERVICE_URL ?? 'http://127.0.0.1:3000';
if (!token) {
  console.error('Set SALES (or TOKEN) to a token first: `npm start` prints the export lines.');
  process.exit(1);
}

const socket = new WebSocket(`${base.replace(/^http/, 'ws')}/live`);
socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth', token })));
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data)) as { type: string };
  const line = JSON.stringify(message);
  console.log(new Date().toISOString().slice(11, 23), line.length > 220 ? `${line.slice(0, 220)}...` : line);
  if (message.type === 'ready') {
    socket.send(JSON.stringify({ type: 'select', projectId, itemId }));
    socket.send(JSON.stringify({ type: 'watch', projectId }));
  }
});
socket.addEventListener('close', (event) => {
  console.log(`closed: ${event.code} ${event.reason}`);
  process.exit(0);
});
console.log(`Watching ${projectId}; Ctrl-C to stop.`);
