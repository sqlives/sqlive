import { useEffect, useRef, useState } from 'react';

type Loaded = typeof import('./codeEditor');

// Loaded once, the first time Edit opens: CodeMirror is bigger than the rest of the page.
let loading: Promise<Loaded> | undefined;
const load = () => (loading ??= import('./codeEditor'));

export type JsonEditorProps = {
  /** The text it starts with. Later changes to it are not shown: the editor owns its text. */
  initial: string;
  onChange: (text: string) => void;
  /** With the text as it is now: a save right after typing comes before React has seen the change. */
  onSave: (text: string) => void;
  onCancel: () => void;
};

/**
 * JSON text to edit: CodeMirror (highlighting, brackets, folding, errors where they are), or a
 * plain text box while it loads, or when it could not be loaded (a standalone page without its
 * `standalone-codeEditor.js`).
 */
export function JsonEditor({ initial, onChange, onSave, onCancel }: JsonEditorProps) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // The editor calls the latest handlers, not the ones of its first render.
  const handlers = useRef({ onChange, onSave, onCancel });
  handlers.current = { onChange, onSave, onCancel };
  // What the plain box holds, carried into CodeMirror if it loads after the user typed.
  const text = useRef(initial);

  useEffect(() => {
    let destroy: (() => void) | undefined;
    let cancelled = false;
    load().then(
      ({ createJsonEditor }) => {
        if (cancelled || !box.current) return;
        destroy = createJsonEditor(box.current, {
          doc: text.current,
          onChange: (value) => {
            text.current = value;
            handlers.current.onChange(value);
          },
          onSave: (value) => handlers.current.onSave(value),
          onCancel: () => handlers.current.onCancel(),
        });
        setState('ready');
      },
      (err) => {
        loading = undefined;
        console.warn('[SQLive devtools] the JSON editor could not be loaded; a plain text box is used', err);
        if (!cancelled) setState('failed');
      }
    );
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, []);

  return (
    <>
      <div ref={box} className="sqd-code" hidden={state !== 'ready'} />
      {state !== 'ready' && (
        <textarea
          className="sqd-edit"
          defaultValue={text.current}
          spellCheck={false}
          autoFocus
          onChange={(event) => {
            text.current = event.target.value;
            onChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 's') {
              event.preventDefault();
              onSave(event.currentTarget.value);
            } else if (event.key === 'Escape') {
              onCancel();
            }
          }}
        />
      )}
    </>
  );
}
