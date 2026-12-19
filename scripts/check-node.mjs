// Runs before `npm start` and `npm test`: a clear message instead of a
// confusing error on a Node version that is too old.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(
    `This service needs Node.js 22.12 or newer (it runs TypeScript directly); this is ${process.versions.node}.\n` +
      'Install a newer Node (for example with nvm: nvm install 24), or use the Dockerfile.',
  );
  process.exit(1);
}
