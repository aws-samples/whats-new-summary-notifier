import * as fs from 'fs';
import * as path from 'path';
import { GENERAL_NOTES, MODE_NOTES, NOTES_MORE, NOTES_TITLE, TEST_NOTE, type Note } from '../console/src/notes';

const src = (file: string) => fs.readFileSync(path.join(__dirname, '..', 'console', 'src', file), 'utf8');

const allNotes: Note[] = [
  NOTES_TITLE,
  ...Object.values(MODE_NOTES),
  TEST_NOTE,
  ...GENERAL_NOTES.flatMap((n) => [n.title, n.body]),
  NOTES_MORE,
];

describe('Console notes', () => {
  test('every note has Japanese and English text', () => {
    for (const note of allNotes) {
      expect(note.ja.trim()).not.toBe('');
      expect(note.en.trim()).not.toBe('');
      // The Japanese text has Japanese characters, the English text has none
      expect(note.ja).toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/);
      expect(note.en).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/);
    }
  });

  test('the deploy dialog has a note for each mode', () => {
    expect(Object.keys(MODE_NOTES).sort()).toEqual(['destroy', 'new', 'update']);
    expect(MODE_NOTES.destroy.en).toContain('last 7 days');
    expect(MODE_NOTES.destroy.en).toContain('Update');
    expect(MODE_NOTES.destroy.ja).toContain('直近 7 日');
  });

  test('the panel covers each known limitation of the documents', () => {
    expect(GENERAL_NOTES.map((n) => n.title.en)).toEqual([
      'Delivery is at least once',
      'Use Update to change settings',
      'One build per tenant at a time',
      'Deploy a new tenant once',
      'Use the console in one tab',
      'Run one Test at a time',
    ]);
  });

  test('the app shows the notes panel, the dialog note and the Test note', () => {
    const app = src('App.tsx');
    expect(app).toContain("from './ConsoleNotes'");
    expect(app).toContain('<ConsoleNotes />');
    expect(app).toContain('<ModeNote mode={deployMode} />');
    expect(app).toContain('<TestNote />');

    const component = src('ConsoleNotes.tsx');
    expect(component).toContain('<details');
    expect(component).toContain('<summary');
    for (const name of ['GENERAL_NOTES', 'MODE_NOTES', 'NOTES_MORE', 'NOTES_TITLE', 'TEST_NOTE']) {
      expect(component).toContain(name);
    }
  });
});
