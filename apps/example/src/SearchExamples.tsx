import { useRef } from 'react';
import { SEARCH_EXAMPLES } from '@sqlive/bench';

/**
 * A button next to the search box, and the dialog it opens: example searches for every language
 * of the dataset. Picking one puts it in the search box.
 */
export function SearchExamples({ onPick }: { onPick: (query: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pick = (query: string) => {
    onPick(query);
    dialog.current?.close();
  };
  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()} title="Example searches">
        Examples
      </button>
      <dialog
        ref={dialog}
        className="examples"
        onClick={(e) => {
          // A click on the backdrop lands on the dialog itself.
          if (e.target === dialog.current) dialog.current.close();
        }}
      >
        <div className="examples-head">
          <strong>Example searches</strong>
          <button type="button" onClick={() => dialog.current?.close()}>
            Close
          </button>
        </div>
        <p className="examples-intro">
          Click one to search it. <span className="both-tag">title + comments</span> finds tasks by their title and
          through their comments: the title matches come first, under Tasks.
        </p>
        <div className="examples-body">
          {SEARCH_EXAMPLES.map((group) => (
            <section key={group.language}>
              <div className="examples-language">{group.language}</div>
              {group.examples.map((example) => (
                <button type="button" key={example.query} className="example-row" onClick={() => pick(example.query)}>
                  <code>{example.query}</code>
                  <span>
                    {example.note}
                    {example.both && <span className="both-tag">title + comments</span>}
                  </span>
                </button>
              ))}
            </section>
          ))}
        </div>
      </dialog>
    </>
  );
}
