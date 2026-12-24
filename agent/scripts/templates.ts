/**
 * Print every WhatsApp template as Meta's template API wants it created.
 *
 *   AGENT_PUBLIC_URL=https://wa.example.test node agent/scripts/templates.ts
 *
 * Submitting and getting them approved is an operator step in Meta's console;
 * this is the payload, with the sample values, so nothing is typed by hand.
 */
import { templateNames, templateSubmission } from '../src/whatsapp/templates.ts';

const publicUrl = String(process.env.AGENT_PUBLIC_URL ?? '').trim();
const templates = templateNames().map((name) => templateSubmission(name, publicUrl));
process.stdout.write(`${JSON.stringify({ templates }, null, 2)}\n`);
