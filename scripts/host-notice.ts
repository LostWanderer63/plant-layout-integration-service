// Sends a change notice to the service the way the host would, signed with
// $HOST_WEBHOOK_SECRET. Workspaces watching the project see project_changed.
//
//   npm run host-notice -- [projectId] [itemId ...]
import { randomUUID } from 'node:crypto';
import { signHostNotice } from '../src/webhook.ts';

const [projectId = 'P-24117', ...itemIds] = process.argv.slice(2);
const secret = process.env.HOST_WEBHOOK_SECRET;
const base = process.env.SERVICE_URL ?? 'http://127.0.0.1:3000';
if (!secret) {
  console.error('Set HOST_WEBHOOK_SECRET first: `npm start` prints the export line.');
  process.exit(1);
}

const body = JSON.stringify({ id: `evt-${randomUUID()}`, projectId, itemIds: itemIds.length > 0 ? itemIds : ['DRV-01'] });
const res = await fetch(`${base}/webhooks/host`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-host-signature': signHostNotice(secret, body) },
  body,
});
console.log(res.status, await res.text());
