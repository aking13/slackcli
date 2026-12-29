// `conversations read --output <file>`: the command writes its own result to a
// file, so a caller never has to parse a large payload out of a pipe. Carried
// over from aking13/slackcli (see FORK.md).
import { writeFile } from 'node:fs/promises';

/**
 * Write `content` to `path`, replacing an existing file, and return the number
 * of bytes written. A new file is owner-only (0600): the content is workspace
 * messages. A missing parent directory is an error, never created.
 */
export async function writeOutputFile(path: string, content: string): Promise<number> {
  await writeFile(path, content, { mode: 0o600 });
  return Buffer.byteLength(content);
}
