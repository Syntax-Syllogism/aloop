import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// Pause the postcondition after the agent has committed and exited. This
// makes the interruption reproducible without leaving an orphaned agent.
const parent = Number(process.argv[2]);
await writeFile(process.env.E2E_INTERRUPT_MARKER, '');
for (let attempt = 0; attempt < 200; attempt++) {
  try {
    process.kill(parent, 0);
  } catch (error) {
    if (error.code === 'ESRCH') break;
    throw error;
  }
  await delay(25);
}
