// Generate ADMIN_PASSWORD_HASH. Usage: npm run hash-password  (prompts)  or  echo 'pw' | npm run hash-password
import readline from 'node:readline';
import { hashPassword } from '../src/plugins/auth.js';

async function readPassword() {
  if (!process.stdin.isTTY) {
    let data = '';
    for await (const chunk of process.stdin) data += chunk;
    return data.replace(/\r?\n$/, '');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = (s) => { if (!s.includes('\n') && !s.startsWith('Password')) rl.output.write('*'); else rl.output.write(s); };
  const pw = await new Promise((resolve) => rl.question('Password: ', resolve));
  rl.close();
  process.stdout.write('\n');
  return pw;
}

const pw = await readPassword();
if (!pw || pw.length < 10) {
  console.error('Use a password of at least 10 characters.');
  process.exit(1);
}
console.log(hashPassword(pw));
