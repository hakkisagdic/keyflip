// The words of `keyflip conv search` and `conv context` that are options, and the words that are the query (FAB-4937).
//
// People search for command lines: `conv search git push --force-with-lease`, `conv search "-Xmx4g heap"`. Those
// words were taken for options and dropped, and a query of nothing else ended in the usage text.
//   - everything after a bare `--` is the query
//   - a word with a blank in it is text, whatever it starts with: no option is written like that
//   - once the query has begun, a dash word that is no option of these commands belongs to it
// A dash word nobody knows in front of the query is still left out: it is most likely a mistyped option.

const SWITCHES = [
  '--hybrid',
  '--semantic',
  '--lexical',
  '--exact',
  '--raw',
  '--images',
  '--has-image',
  '--mine',
  '--rerank',
  '--no-subagents',
  '--no-redact',
  '--json',
  // a first search without an index builds one with these
  '--embed',
  '--no-embed',
  '--no-raw',
];

// -> { options: the words the command reads its options from, query: the text }
function splitQuery(args, valueFlags) {
  const options = [];
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      words.push(...args.slice(i + 1));
      break;
    }
    if (valueFlags.indexOf(a) !== -1) {
      options.push(a);
      if (i + 1 < args.length && args[i + 1] !== '--') options.push(args[++i]);
    } else if (SWITCHES.indexOf(a) !== -1) options.push(a);
    else if (a[0] !== '-' || a === '-' || /\s/.test(a) || words.length) words.push(a);
  }
  return { options: options, query: words.join(' ').trim() };
}

export { splitQuery, SWITCHES };
