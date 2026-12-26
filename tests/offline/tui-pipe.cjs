// Pipe-backed terminal for Pi's interactive mode. Network guard is loaded separately.
Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
process.stdout.columns = 120;
process.stdout.rows = 160;
