export const PROGRESS_EXCERPT_LIMIT = 500;
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const sentenceEnd = /[.!?]["'”’)`*_\]]*$/u;
const danglingListMarker = /(?:^|\n)[ \t]*(?:[-*+]|\d+[.)])[ \t]*$/u;

function cleanEnd(text: string) {
  return text.replace(danglingListMarker, '').trimEnd();
}

export function progressExcerpt(input: string, truncated = false): string {
  const text = input.trim();
  if (!truncated && text.length <= PROGRESS_EXCERPT_LIMIT) {
    return cleanEnd(text);
  }

  let end = 0;
  for (const { segment, index } of sentences.segment(text)) {
    const sentence = segment.trimEnd();
    const boundary = index + sentence.length;
    if (boundary > PROGRESS_EXCERPT_LIMIT || (truncated && boundary >= text.length)) {
      break;
    }
    if (sentenceEnd.test(sentence)) {
      end = boundary;
    }
  }
  return cleanEnd(text.slice(0, end));
}

export function savedProgressExcerpt(input: string): string {
  const text = input.trim();
  if (text.endsWith('…')) {
    return progressExcerpt(text.slice(0, -1), true);
  }
  // Earlier Cursor snapshots could hit the storage limit without a truncation mark.
  return progressExcerpt(
    text,
    text.length === PROGRESS_EXCERPT_LIMIT && !sentenceEnd.test(text),
  );
}
