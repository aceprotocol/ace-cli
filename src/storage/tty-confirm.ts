import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { isatty } from 'node:tty';

const CONFIRM_SUFFIX_LEN = 5;
const COUNTDOWN_SECONDS = 5;

/** Keys are destroyed by a person at a terminal, never by a script. */
export function requireTTY(isTTY: boolean = isatty(0)): void {
  if (!isTTY) {
    throw new Error(
      'This operation requires an interactive terminal (TTY). ' +
      'Key destruction cannot be performed in scripts or piped input.',
    );
  }
}

/** Derived from the ACE ID, so the prompt cannot be answered by blind copy and paste. */
export function buildConfirmWord(aceId: string | null): string {
  if (aceId !== null && aceId.length >= CONFIRM_SUFFIX_LEN + 1) {
    return `destroy-${aceId.slice(-CONFIRM_SUFFIX_LEN)}`;
  }
  return 'destroy';
}

/** What replaces the current identity instead of a newly generated one. */
export type Replacement = { importing: string } | { recovering: string };

export function resetNotice(aceId: string | null, unreadableReason?: string, replacement?: Replacement): string {
  const then = replacement === undefined
    ? ['A new identity will be generated', 'All peers must re-discover your new identity']
    : 'recovering' in replacement
    ? [
      `The recovered identity replaces it: ${replacement.recovering}`,
      'Its root moves to the next-root file\'s key and it is registered on the relay; every earlier delegation is revoked',
    ]
    : [
      `The imported identity replaces it: ${replacement.importing}`,
      'It is re-keyed and registered on the relay; the previous custodian\'s keys stop being current',
    ];
  const steps = ['Your current identity key will be permanently deleted', ...then];
  return '\n' +
    '  IDENTITY RESET — THIS CANNOT BE UNDONE\n' +
    '\n' +
    (aceId !== null
      ? `  ACE ID: ${aceId}\n`
      : `  ACE ID: unknown (existing identity is unreadable: ${unreadableReason ?? 'unknown error'})\n`) +
    '\n' +
    '  What will happen:\n' +
    steps.map((step, i) => `    ${i + 1}. ${step}\n`).join('') +
    '\n';
}

export async function confirmKeyDestruction(
  aceId: string | null, unreadableReason?: string, replacement?: Replacement,
): Promise<void> {
  requireTTY();

  const confirmWord = buildConfirmWord(aceId);

  process.stderr.write(resetNotice(aceId, unreadableReason, replacement) + `  Type '${confirmWord}' to confirm: `);

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>(resolve => {
    rl.question('', (ans) => { rl.close(); resolve(ans.trim()); });
  });

  if (answer !== confirmWord) {
    throw new Error('Identity reset aborted.');
  }

  process.stderr.write('\nDestruction begins in: ');
  for (let i = COUNTDOWN_SECONDS; i >= 1; i--) {
    process.stderr.write(`${i}... `);
    await sleep(1000);
  }
  process.stderr.write('\n');
}
