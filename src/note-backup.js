import fs from 'node:fs/promises';
import path from 'node:path';
import { exportNotes, importNotes, PORTABLE_NOTES_MAX_BYTES } from './note-store.js';
import { StoreError } from './store.js';

export async function writeNotesBackup(db, tenant, filename) {
  if (typeof filename!=='string' || !filename.trim()) throw new StoreError('output file is required',400,{code:'invalid_note_backup_path'});
  const data=await exportNotes(db,tenant);
  const text=`${JSON.stringify(data,null,2)}\n`;
  if (Buffer.byteLength(text,'utf8')>PORTABLE_NOTES_MAX_BYTES) throw new StoreError(`portable notes export exceeds ${PORTABLE_NOTES_MAX_BYTES} bytes`,400,{code:'note_backup_too_large'});
  await fs.writeFile(path.resolve(filename),text,{encoding:'utf8',flag:'wx'});
  return { file:path.resolve(filename), project:tenant.repo_name, notes:data.notes.length, request_keys:data.request_keys.length };
}

export async function readNotesBackup(db, tenant, filename) {
  if (typeof filename!=='string' || !filename.trim()) throw new StoreError('input file is required',400,{code:'invalid_note_backup_path'});
  const file=path.resolve(filename);
  const stat=await fs.stat(file);
  if (!stat.isFile() || stat.size>PORTABLE_NOTES_MAX_BYTES) throw new StoreError(`portable notes file exceeds ${PORTABLE_NOTES_MAX_BYTES} bytes or is not a file`,400,{code:'note_backup_too_large'});
  let data;
  try { data=JSON.parse(await fs.readFile(file,'utf8')); } catch { throw new StoreError('portable notes file is not valid JSON',400,{code:'invalid_note_backup'}); }
  return importNotes(db,tenant,data);
}
