import { createRoot } from 'react-dom/client';
import { App } from './App';
import { openDatabase } from './db';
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
  (opened) => root.render(<App opened={opened} />),
  (err) => {
    console.error(err);
    root.render(<div className="boot error">Could not open the database: {String(err?.message || err)}</div>);
  }
);
