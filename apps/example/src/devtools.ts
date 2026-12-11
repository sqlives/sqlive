import { mount } from '@sqlive/devtools';
import { FILE_NAME, startWorker } from './db';

// The bench's database, from another tab: same file, same worker.
void mount(document.body, { databases: [{ fileName: FILE_NAME, worker: startWorker, title: 'bench.sqlite3' }] });
