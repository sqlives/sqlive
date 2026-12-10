import { createRoot } from 'react-dom/client';
import { App } from './App';
import { FILE_NAME, openDatabase, startWorker } from './db';
import { startFrameMonitor } from '@sqlive/bench';
import './styles.css';

// No StrictMode: its double mount would open a second worker, which cannot get the OPFS lock the
// first one holds and would silently fall back to memory.
const root = createRoot(document.getElementById('root')!);
const params = new URLSearchParams(location.search);
const persistent = params.get('mem') !== '1';
const multiTab = params.get('tabs') !== '0';

root.render(<div className="boot">Opening SQLite…</div>);
startFrameMonitor();

openDatabase(persistent, multiTab).then(
  (opened) => {
    root.render(<App opened={opened} />);
    // The devtools in this page too, behind a button in the corner (devtools.html has them on a page of their own).
    // Only for the file in OPFS shared by the tabs: the panel joins it as one more tab.
    if (persistent && multiTab) {
      void import('@sqlive/devtools').then(({ mountFloating }) =>
        mountFloating({ databases: [{ fileName: FILE_NAME, worker: startWorker }], position: 'bottom-right' })
      );
    }
  },
  (err) => {
    console.error(err);
    root.render(<div className="boot error">Could not open the database: {String(err?.message || err)}</div>);
  }
);
