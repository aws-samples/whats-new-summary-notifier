import { GENERAL_NOTES, MODE_NOTES, NOTES_MORE, NOTES_TITLE, TEST_NOTE, type Note } from './notes';

// One note in both languages: Japanese first, English below it
function Bilingual({ note }: { note: Note }) {
  return (
    <>
      <span className="block">{note.ja}</span>
      <span className="block text-gray-400">{note.en}</span>
    </>
  );
}

// Short note at the top of the deploy dialog
export function ModeNote({ mode }: { mode: 'new' | 'update' | 'destroy' | null }) {
  if (!mode) return null;
  return (
    <p className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-md px-3 py-2">
      <Bilingual note={MODE_NOTES[mode]} />
    </p>
  );
}

// Short note under the heading of the stack list, for the Test button
export function TestNote() {
  return (
    <p className="text-xs text-gray-500 mt-1">
      {TEST_NOTE.ja} <span className="text-gray-400">{TEST_NOTE.en}</span>
    </p>
  );
}

// Folding panel with all notes, closed by default
export function ConsoleNotes() {
  return (
    <details className="bg-white rounded-lg border border-gray-200 mb-6">
      <summary className="px-4 py-3 text-sm font-semibold text-gray-900 cursor-pointer select-none">
        ℹ️ {NOTES_TITLE.ja} / {NOTES_TITLE.en}
      </summary>
      <div className="px-4 pb-4 border-t border-gray-100">
        <ul className="mt-3 space-y-3">
          {GENERAL_NOTES.map((n) => (
            <li key={n.title.en} className="text-xs text-gray-600">
              <p className="font-semibold text-gray-700 mb-0.5">{n.title.ja} / {n.title.en}</p>
              <Bilingual note={n.body} />
            </li>
          ))}
        </ul>
        <p className="text-xs text-gray-500 mt-3">
          <Bilingual note={NOTES_MORE} />
        </p>
      </div>
    </details>
  );
}
