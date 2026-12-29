// Test-only stand-in for `docker exec -i ... --stdio`.
// Exits 137 after FAKE_BRIDGE_DIE_AFTER_MS when set; otherwise exits when its stdin ends.
const dieAfter = Number(process.env.FAKE_BRIDGE_DIE_AFTER_MS || 0);
if (dieAfter > 0) setTimeout(() => process.exit(137), dieAfter);
process.stdin.on('error', () => {});
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
