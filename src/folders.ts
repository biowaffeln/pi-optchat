import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { record } from './cache.ts';
import { dataHome } from './profiles.ts';
import { atomicWrite } from './store.ts';

/** What a folder in ~/.optchat/folders.json says: open this profile, or `false` for "show the picker, don't ask again". */
export type FolderChoice = string | false;
export interface FolderEntry { folder: string; choice: FolderChoice }

export const foldersFile = () => join(dataHome(), 'folders.json');

/** The folder as the map stores it: absolute, with symlinks resolved (so /tmp and /private/tmp are one folder). */
export function canonical(folder: string) {
  const absolute = resolve(folder);
  try { return realpathSync.native(absolute); } catch { return absolute; }
}

/** The whole map. A missing, unreadable or malformed file is an empty map; entries that are neither a profile name nor `false` are skipped. */
export function readFolders(): Map<string, FolderChoice> {
  const folders = new Map<string, FolderChoice>();
  let value: unknown;
  try { value = JSON.parse(readFileSync(foldersFile(), 'utf8')); } catch { return folders; }
  if (!record(value)) return folders;
  for (const [folder, choice] of Object.entries(value))
    if (isAbsolute(folder) && (choice === false || typeof choice === 'string' && choice.trim())) folders.set(resolve(folder), choice === false ? false : choice.trim());
  return folders;
}

const contains = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === '' || !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};

/** The deepest entry for `cwd` itself or one of its ancestors, so a subfolder's own entry wins over its parent's. */
export function folderEntry(cwd: string, folders = readFolders()): FolderEntry | undefined {
  const here = canonical(cwd);
  let best: FolderEntry | undefined;
  for (const [folder, choice] of folders)
    if (contains(folder, here) && (!best || folder.length > best.folder.length)) best = { folder, choice };
  return best;
}

const save = (folders: Map<string, FolderChoice>) => {
  const sorted = Object.fromEntries([...folders].sort(([a], [b]) => a.localeCompare(b)));
  atomicWrite(foldersFile(), JSON.stringify(sorted, null, 2) + '\n');
};

/** Saves `choice` for `folder` (canonicalized), replacing what that exact folder had. */
export function setFolder(folder: string, choice: FolderChoice) {
  const folders = readFolders();
  folders.set(canonical(folder), choice);
  save(folders);
}

/** Removes the entry that applies to `cwd`, if any, and returns it. */
export function forgetFolder(cwd: string): FolderEntry | undefined {
  const folders = readFolders(), entry = folderEntry(cwd, folders);
  if (!entry) return undefined;
  folders.delete(entry.folder);
  save(folders);
  return entry;
}

/** `~/…` for folders under the home directory, for prompts. */
export function shortFolder(folder: string) {
  const home = canonical(homedir());
  return contains(home, folder) ? join('~', relative(home, folder)) : folder;
}

export const ALWAYS = { yes: 'Yes', no: 'No', never: 'Don\'t ask again' } as const;

/** The `/optchat` menu's "forget folder" description for `cwd`, when an entry applies there. */
export function folderItem(cwd: string) {
  const entry = folderEntry(cwd);
  return entry && `Stop ${shortFolder(entry.folder)} from ${entry.choice === false ? 'skipping the question' : `opening ${entry.choice}`}`;
}
