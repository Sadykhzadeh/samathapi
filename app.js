import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { mathGen } from 'samathgen';
import { createCache } from './cache.js';
import { evaluate, workingOf } from './evaluate.js';
import { buildSpec } from './openapi.js';

// Node's own defaults are 300 s for a whole request and 60 s for its headers,
// which lets a client that sends half a request line hold a socket for five
// minutes. These are generous for a real client on a slow link.
export const REQUEST_TIMEOUT_MS = 60_000;
export const HEADERS_TIMEOUT_MS = 20_000;
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;
// Node only looks for the timeouts above this often, so a header timeout is
// otherwise enforced up to 30 s late.
export const CHECK_INTERVAL_MS = 5_000;

// Env values are strings and every non-empty string is truthy, so only the
// exact string "true" counts as yes.
export const flag = (value) => value === 'true';

// Lengths are clamped: a very long task collapses into "*0*0*0..." and is
// longer than a client such as SaMathCLI reads back.
export const LENGTH_MIN = 2;
export const LENGTH_MAX = 12;
// Whole numbers only: parseInt would read "3.5" as 3 and "8080x" as 8080.
const wholeSetting = (value) => (/^-?[0-9]+$/.test(value ?? '') ? Number(value) : NaN);

const toLength = (value, fallback) => {
  const parsed = wholeSetting(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, LENGTH_MIN), LENGTH_MAX);
};

// A number that is not a port would make listen() throw before the server
// could say anything, so it falls back like any other unusable value.
const toPort = (value) => {
  const parsed = wholeSetting(value);
  return parsed >= 1 && parsed <= 65535 ? parsed : 3000;
};

// Left unset, a task is kept to MAX_MOST, as samathgen keeps it when it is not told.
const toMax = (value) => {
  const parsed = wholeSetting(value);
  return parsed >= MAX_LEAST && parsed <= MAX_MOST ? parsed : undefined;
};

// The operators a configured default names, in the generator's order. A name
// that is unknown or given twice makes the setting unusable, and every
// operator stays allowed.
const toOperators = (value) => {
  const names = typeof value === 'string' ? value.split(',') : [];
  const usable = names.length > 0
    && names.every((name) => Object.hasOwn(OPERATOR_NAMES, name))
    && new Set(names).size === names.length;
  return usable ? Object.keys(OPERATOR_NAMES).filter((name) => names.includes(name)) : undefined;
};

// The answer range for every request that names none. Both or neither, as a
// request has them, and within the limits a request has; a range the max
// rules out is left out.
const toAnswers = (min, most, max) => {
  const least = wholeSetting(min);
  const top = wholeSetting(most);
  const usable = least >= ANSWER_LEAST && least <= top && top <= ANSWER_LIMIT
    && top - least <= ANSWER_SPAN && (max === undefined || top <= max);
  return usable ? { min: least, max: top } : undefined;
};

export const readConfig = (env) => ({
  lengthFrom: toLength(env.lengthFrom, 2),
  lengthTo: toLength(env.lengthTo, 4),
  // `never` is what a request may ask for as well.
  brackets: env.brackets === 'never' ? 'never' : flag(env.brackets),
  // On unless switched off, so only the exact string "false" counts as no.
  negatives: env.negatives !== 'false',
  max: toMax(env.max),
  answers: toAnswers(env.answerMin, env.answerMax, toMax(env.max)),
  operators: toOperators(env.operators),
  accessLog: flag(env.accessLog),
  port: toPort(env.PORT),
});

const genNumber = (first, second, random = Math.random) => {
  [first, second] = [Math.min(first, second), Math.max(second, first)];
  return first + Math.floor(random() * (second - first + 1));
};

// samathgen 0.1.3 got about 3% of its tasks wrong ("7*2-1*2" reported as 14)
// and wrote another 3.6% in a notation such as "-30+-41+88" or "3*-1*3+20",
// and a pupil answering the first kind is marked wrong for being right.
// 1.0 builds every task so that it works out to its answer, and its tests
// say so, but a task is still only served once it does by evaluate()'s rules;
// anything else is drawn again. That never redraws now, and costs one parse
// per task.
const ATTEMPTS = 500;

// The text of a task that is sound, undefined for one that is not. `asked` is
// the range [low, high] the request wants the answer from.
const soundText = ({ task, answer }, { negatives, answer: asked }) => {
  const text = task.join('');
  const sound = evaluate(text, { negatives }) === answer
    && (asked === undefined || (answer >= asked[0] && answer <= asked[1]));
  return sound ? text : undefined;
};

// Returns the task with the text it was checked as, so that a caller which needs
// the text does not join the task a second time.
export const drawSound = (generate, length, options) => {
  // A seed names one task, so asking again would only give the same one.
  const attempts = options.seed === undefined ? ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = generate(length, options);
    const text = soundText(result, options);
    if (text !== undefined) return { result, text };
  }
  return null;
};

const shuffle = (items, random) => {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
};

// samathgen 1.0 draws four of six numbers in a row over the answer, whose
// rank among them is drawn first, so it is as likely to be the smallest as
// the largest or either between, whatever the four look like. That alone
// still lets a pupil rule options out by size, because every answer comes
// from one range, 10 to 20 unless the request names its own, and a pupil who
// has done a few quizzes knows it: of 6, 7, 8 and 10 only 10 can be right. So an answer in the range draws its four from sets that stay
// inside it, each four numbers that fit in six in a row, weighted so that the
// sets holding any one number weigh 1 in all. A set then comes up as often
// for each of its four numbers, and seeing it says nothing about which one is
// the answer. The weights start as the number of places a set's shape fits in
// six in a row, which is how often the window above gives it, and are scaled
// number by number until every sum is 1; 200 rounds get there to the last
// bit. A range of fewer than four numbers has no such set and falls back on
// the window alone.
export const DEFAULT_RANGE = { min: 10, max: 20 };

// Nothing in the sets depends on where a range starts, only on how wide it is,
// so they are worked out from 0 to the width and moved along by the least
// number of the range that asks for them.
const buildOptionSets = (width) => {
  if (width + 1 < 4) return { holding: new Map() };
  const sets = [];
  for (let low = 0; low + 3 <= width; low++) {
    for (let places = 1; places < 64; places += 2) {
      const numbers = [0, 1, 2, 3, 4, 5]
        .filter((place) => (places >> place) & 1)
        .map((place) => low + place);
      if (numbers.length === 4 && numbers[3] <= width) {
        sets.push({ numbers, weight: 6 - (numbers[3] - low) });
      }
    }
  }
  const weights = Float64Array.from(sets, (set) => set.weight);
  const flat = Uint16Array.from(sets.flatMap((set) => set.numbers));
  const lists = Array.from({ length: width + 1 }, () => []);
  sets.forEach(({ numbers: held }, index) => {
    for (const n of held) lists[n].push(index);
  });
  const holding = new Map(lists.map((list, n) => [n, Int32Array.from(list)]));
  for (let round = 0; round < 200; round++) {
    for (const group of holding.values()) {
      let total = 0;
      for (let i = 0; i < group.length; i++) total += weights[group[i]];
      for (let i = 0; i < group.length; i++) weights[group[i]] /= total;
    }
  }
  return { holding, numbers: flat, weights };
};

// Building a width's sets takes a few milliseconds for the widest. A request
// can ask for at most ANSWER_SPAN + 1 widths, so every width is kept once it
// is built, and a range that starts somewhere new costs no building, since
// only its width is looked up. With all 101 widths built the sets hold about
// 1.3 MB of heap, outside the 4 MB answer cache.
const optionSetsByWidth = new Map();
const optionSetsFor = (width) => {
  let sets = optionSetsByWidth.get(width);
  if (sets === undefined) {
    sets = buildOptionSets(width);
    optionSetsByWidth.set(width, sets);
  }
  return sets;
};

// Where samathgen draws an answer from when it is not told: 10 to 20, or from
// half of a max below 20 up to the max.
const defaultRange = (max) => (max === undefined || max >= 20
  ? DEFAULT_RANGE
  : { min: Math.floor((max + 1) / 2), max });

// `random` is Math.random unless the options of a seeded task are being drawn.
//
// The sets keep every option inside a range of four answers or more. Around
// an answer of a narrower range there is no such set, and the four fall in the
// window alone, which has no idea of the zero a class without negative
// numbers stops at or of the max a task is kept to. `floor` and `ceiling` say
// where the window must stop, and the answer then takes the places in it that
// have room, each as likely as the others, as samathgen does near its ends.
export const drawOptions = (answer, range = DEFAULT_RANGE, random = Math.random, { floor = -Infinity, ceiling = Infinity } = {}) => {
  const { holding, numbers, weights } = optionSetsFor(range.max - range.min);
  const members = holding.get(answer - range.min);
  if (members) {
    let left = random();
    let chosen = members[members.length - 1];
    for (const member of members) {
      if ((left -= weights[member]) < 0) {
        chosen = member;
        break;
      }
    }
    return shuffle([0, 1, 2, 3].map((i) => numbers[chosen * 4 + i] + range.min), random);
  }
  const below = answer - floor;
  const above = ceiling - answer;
  const fewest = 3 - Math.min(above, 3);
  const rank = fewest + Math.floor(random() * (Math.min(below, 3) - fewest + 1));
  let pattern;
  do {
    pattern = shuffle([0, 1, 2, 3, 4, 5], random).slice(0, 4).sort((a, b) => a - b);
  } while (pattern[rank] - pattern[0] > below || pattern[3] - pattern[rank] > above);
  return shuffle(pattern.map((place) => answer + place - pattern[rank]), random);
};

// samathgen throws a TypeError for an option it does not have or a value of
// the wrong type, and a RangeError for a value out of range or a combination
// that cannot be built. The request is checked before it gets here, so either
// means the options the server passed are wrong, never a fault in the
// generator itself, and neither may come out as a 500. Only what the
// generator throws is read this way: a TypeError from the server's own code
// is still a 500.
class Refused extends Error {}

const refusing = (generate) => (length, options) => {
  try {
    return generate(length, options);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw new Refused(error.message, { cause: error });
    }
    throw error;
  }
};

// How many tasks one request may ask for. A quiz is a few dozen questions at
// most; past this a count from a query string stops being a quiz.
export const COUNT_MAX = 100;

// The answers a request may ask for: whole numbers from ANSWER_LEAST to
// ANSWER_LIMIT, with at most ANSWER_SPAN between the least and the most. The limit is as far
// as samathgen lets a number go. The span keeps the work of making the options
// give nothing away within a few milliseconds: the sets for a width that has
// not been asked for lately take 3.5 ms at 100 wide, 8.5 at 200, 31 at 500.
export const ANSWER_LEAST = 0;
export const ANSWER_LIMIT = 10000;
export const ANSWER_SPAN = 100;

// The operators a request may name, spelt out because + is a space in a query
// string and * and / are a trouble to type. The generator takes the symbols.
export const OPERATOR_NAMES = { add: '+', subtract: '-', multiply: '*', divide: '/' };

const symbolsOf = (names) => Object.entries(OPERATOR_NAMES).filter(([name]) => names.includes(name)).map(([, symbol]) => symbol);

// How far from zero a request may let any number go, in the task and on the
// way to its answer. samathgen takes 10 to 10000 and uses 10000 when it is
// not told.
export const MAX_LEAST = 10;
export const MAX_MOST = 10000;

// A seed is a 32-bit number, which is what the API has always taken; samathgen
// takes more, but a seed past this is not one a request may name.
export const SEED_MAX = 2 ** 32 - 1;

const wholeNumber = (value) =>
  typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : NaN;

// mulberry32: a small generator with a 32-bit state, plenty for picking the
// length and the options of a seeded task and the same on every machine.
const mulberry32 = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// What a request asks for. A value that is given but unusable is a 400 naming
// it and what was sent, not a quiet fallback: a client that asked for 20 terms
// should hear that it cannot have them. Every parameter that is wrong is
// named at once, so a request is fixed in one go. Without a length each task
// draws its own from the configured range. A name sent twice arrives as an
// array, which is refused as well.
const sent = (value) => {
  const characters = Array.from(value);
  const text = characters.length > 24 ? `${characters.slice(0, 24).join('')}...` : value;
  return JSON.stringify(text);
};

const complaint = (name, rule, value) => (Array.isArray(value)
  ? `${name} was sent ${value.length} times, send it once`
  : `${name} must be ${rule}, not ${sent(value)}`);

// A parameter this server does not know is ignored, as a client may send
// more than an older server takes, unless it is a typo of one it does: a
// teacher who sends bracket=true should hear that it did nothing, not get a
// worksheet without brackets.
export const PARAMETERS = ['length', 'brackets', 'negatives', 'operators', 'max', 'count', 'seed', 'answerMin', 'answerMax', 'working'];

const LONGEST = Math.max(...PARAMETERS.map((name) => name.length));

// Two rows swapped back and forth, so that a name costs no allocation per
// character: a query string may hold a thousand names to compare.
const distance = (a, b) => {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  let next = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    next[0] = i;
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [row, next] = [next, row];
  }
  return row[b.length];
};

const misspelt = (name) => {
  const limit = name.length < 5 ? 1 : 2;
  // A name too long to be within `limit` of any of them is not compared: the
  // work grows with its length, and a query string may be 16 KB of one name.
  if (name.length < 3 || name.length > LONGEST + limit || PARAMETERS.includes(name)) return undefined;
  const lower = name.toLowerCase();
  let near;
  let nearest = Infinity;
  for (const known of PARAMETERS) {
    // Two names of lengths that differ by more than `limit` are never that
    // close, so the distance is not worked out for them.
    if (Math.abs(known.length - name.length) > limit) continue;
    const apart = distance(lower, known.toLowerCase());
    if (apart <= limit && apart < nearest) {
      near = known;
      nearest = apart;
    }
  }
  return near && `unknown parameter ${sent(name)}, did you mean ${near}?`;
};

const readRequest = (query, config, asText) => {
  const { length, brackets, negatives, operators, max, count, seed, working } = query;
  const request = {
    length: undefined,
    brackets: config.brackets,
    negatives: config.negatives,
    operators: config.operators && symbolsOf(config.operators),
    max: config.max,
    count: undefined,
    seed: undefined,
    answers: undefined,
    working: false,
  };
  const errors = Object.keys(query).map(misspelt).filter(Boolean);
  if (Array.isArray(query.c)) errors.push(`c was sent ${query.c.length} times, send it once`);
  if (length !== undefined) {
    const parsed = wholeNumber(length);
    if (parsed >= LENGTH_MIN && parsed <= LENGTH_MAX) request.length = parsed;
    else errors.push(complaint('length', `a whole number from ${LENGTH_MIN} to ${LENGTH_MAX}`, length));
  }
  if (brackets !== undefined) {
    // 'never' goes to the generator as it is: it asks for a task with no group
    // in brackets at all, which false does not.
    if (brackets === 'never') request.brackets = 'never';
    else if (brackets === 'true' || brackets === 'false') request.brackets = brackets === 'true';
    else errors.push(complaint('brackets', 'true, false or never', brackets));
  }
  if (negatives !== undefined) {
    if (negatives === 'true' || negatives === 'false') request.negatives = negatives === 'true';
    else errors.push(complaint('negatives', 'true or false', negatives));
  }
  if (operators !== undefined) {
    const names = typeof operators === 'string' ? operators.split(',') : [];
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    if (names.length === 0 || !names.every((name) => Object.hasOwn(OPERATOR_NAMES, name))) {
      errors.push(complaint('operators', 'some of add, subtract, multiply and divide, separated by commas', operators));
    } else if (twice !== undefined) {
      errors.push(`operators names ${twice} twice, name it once`);
    } else {
      // In the generator's order, so that the same operators in another order
      // are the same request.
      request.operators = symbolsOf(names);
    }
  }
  if (max !== undefined) {
    const parsed = wholeNumber(max);
    if (parsed >= MAX_LEAST && parsed <= MAX_MOST) request.max = parsed;
    else errors.push(complaint('max', `a whole number from ${MAX_LEAST} to ${MAX_MOST}`, max));
  }
  if (count !== undefined) {
    const parsed = wholeNumber(count);
    if (parsed >= 1 && parsed <= COUNT_MAX) request.count = parsed;
    else errors.push(complaint('count', `a whole number from 1 to ${COUNT_MAX}`, count));
  }
  if (seed !== undefined) {
    const parsed = wholeNumber(seed);
    if (parsed <= SEED_MAX) request.seed = parsed;
    else errors.push(complaint('seed', `a whole number from 0 to ${SEED_MAX}`, seed));
  }
  if (working !== undefined) {
    if (working === 'true' || working === 'false') request.working = working === 'true';
    else errors.push(complaint('working', 'true or false', working));
  }
  if (request.working && asText) errors.push('working is only for the JSON answer, not the plain line');
  const { answerMin, answerMax } = query;
  if (answerMin !== undefined || answerMax !== undefined) {
    const rule = `a whole number from ${ANSWER_LEAST} to ${ANSWER_LIMIT}`;
    const min = answerMin === undefined ? undefined : wholeNumber(answerMin);
    const max = answerMax === undefined ? undefined : wholeNumber(answerMax);
    const minOk = min >= ANSWER_LEAST && min <= ANSWER_LIMIT;
    const maxOk = max >= ANSWER_LEAST && max <= ANSWER_LIMIT;
    if (answerMin !== undefined && !minOk) errors.push(complaint('answerMin', rule, answerMin));
    if (answerMax !== undefined && !maxOk) errors.push(complaint('answerMax', rule, answerMax));
    if (answerMin === undefined) errors.push('answerMax needs answerMin as well');
    else if (answerMax === undefined) errors.push('answerMin needs answerMax as well');
    else if (minOk && maxOk && min > max) errors.push(`answerMin must not be more than answerMax, ${min} is more than ${max}`);
    else if (minOk && maxOk && max - min > ANSWER_SPAN) {
      errors.push(`answerMax must be at most ${ANSWER_SPAN} more than answerMin, ${max} is ${max - min} more than ${min}`);
    } else if (minOk && maxOk && request.max !== undefined && max > request.max) {
      const fromServer = query.max === undefined ? ', the server\'s default max' : '';
      errors.push(`answerMax must not be more than max, ${max} is more than ${request.max}${fromServer}`);
    }
    if (errors.length === 0) request.answers = { min, max };
  } else if (config.answers) {
    if (request.max !== undefined && config.answers.max > request.max) {
      errors.push(`answerMax must not be more than max, ${config.answers.max} is more than ${request.max}, the server's default answerMax`);
    } else {
      request.answers = config.answers;
    }
  }
  return errors.length > 0 ? { error: errors.join('; ') } : request;
};

// The query string as an object: a name sent once is its value, a name sent
// again turns into an array of its values.
const readQuery = (url) => {
  const query = Object.create(null);
  const at = url.indexOf('?');
  if (at === -1) return query;
  for (const [name, value] of new URLSearchParams(url.slice(at + 1))) {
    if (!(name in query)) query[name] = value;
    else if (Array.isArray(query[name])) query[name].push(value);
    else query[name] = [query[name], value];
  }
  return query;
};

// The weight a q parameter gives, which RFC 9110 allows as 0 to 1 with at most
// three decimals. Any other value gives 0, as a range without a weight does.
const weightOf = (q) => (/^q=(0(\.[0-9]{0,3})?|1(\.0{0,3})?)$/.test(q) ? Number(q.slice(2)) : 0);

// How much an Accept header wants `type`: the q of the most specific range
// that covers it, or 0 when none does.
const wanted = (accept, type) => {
  let best = 0;
  let bestSpecificity = 0;
  for (const part of accept.split(',')) {
    const [range, ...params] = part.split(';');
    const name = range.trim().toLowerCase();
    const specificity = name === type ? 3 : name === `${type.split('/')[0]}/*` ? 2 : name === '*/*' ? 1 : 0;
    if (specificity <= bestSpecificity) continue;
    const q = params.map((param) => param.trim().toLowerCase()).find((param) => param.startsWith('q='));
    best = q === undefined ? 1 : weightOf(q);
    bestSpecificity = specificity;
  }
  return best;
};

// The answer is the plain line for SaMathCLI when `c` says so, and JSON when
// it says anything else. Without a `c` the Accept header decides: plain text
// only when the client asks for it ahead of JSON, so a browser or curl, which
// accept anything, get JSON.
const wantsText = (query, accept) => {
  if (query.c !== undefined) return flag(query.c);
  return accept !== undefined && wanted(accept, 'text/plain') > wanted(accept, 'application/json');
};

// "<task> <opt1>,<opt2>,<opt3>,<opt4> <answer>", the line SaMathCLI parses.
const cliLine = ({ task, answer, quizOptions }) =>
  `${task.join('')} ${quizOptions.join(',')} ${answer}`;

// How far the options of an answer may go: not below 0 without negatives, and
// not past the max, which is MAX_MOST when the request names none.
const room = ({ negatives, max }) => ({ floor: negatives ? -Infinity : 0, ceiling: max ?? MAX_MOST });

// Some options build a task from one draw and not from the next: subtract
// alone within 20, without negatives or brackets, is refused about once in
// twenty draws at 6 numbers and once in two at 7. A refusal says that no task
// can be built, so it is believed only after REFUSALS draws of one task in a
// row, or REFUSALS_IN_ALL over a whole request, which bounds the time that
// options nothing can be built from take. A seeded task goes on to seeds past the
// ones a request can name, always the same ones, so it stays the task for its seed.
export const REFUSALS = 40;
export const REFUSALS_IN_ALL = 200;

const drawBuilt = (generate, length, options, budget) => {
  for (let refused = 0; ; refused++) {
    const seed = options.seed === undefined ? undefined : options.seed + refused * (SEED_MAX + 1);
    try {
      return drawSound(generate, length, seed === undefined ? options : { ...options, seed });
    } catch (error) {
      const again = error instanceof Refused && error.cause instanceof RangeError
        && refused + 1 < REFUSALS && --budget.refusals > 0;
      if (!again) throw error;
    }
  }
};

// The generator is not asked for quiz options: they are drawn below, from the
// range the answer comes from, which it knows nothing about.
// With an answer range the generator draws each task's answer from it, the
// ends included, among the answers the other options can build; one that
// comes back outside it is drawn again.
//
// A seeded task is pinned by handing the seed to the generator. What the
// server picks itself, the length when the request has none and the options,
// comes from a generator of its own that the same seed starts, so the same
// seed is the same task and Math.random has no part in it.
const drawTask = (generate, request, config, budget, seed) => {
  const { answers } = request;
  const random = seed === undefined ? Math.random : mulberry32(seed);
  const length = request.length ?? genNumber(config.lengthFrom, config.lengthTo, random);
  const options = { brackets: request.brackets, negatives: request.negatives };
  if (seed !== undefined) options.seed = seed;
  if (request.operators) options.operators = request.operators;
  if (request.max !== undefined) options.max = request.max;
  if (answers) options.answer = [answers.min, answers.max];
  const drawn = drawBuilt(generate, length, options, budget);
  const quizOptions = drawn && drawOptions(drawn.result.answer, answers ?? defaultRange(request.max), random, room(request));
  return drawn && { text: drawn.text, task: { ...drawn.result, quizOptions } };
};

// A quiz asks each question once, so a task it already holds is drawn again,
// up to ATTEMPTS times before the repeat is served. A narrow request has few
// tasks to give, as an answer of exactly 1 within two numbers has, and 100 of
// them would draw again and again, so the redraws of a whole request are
// limited too: past REDRAWS the rest may repeat. A redraw the generator refuses
// is one of them and is not tried again, as there is a task to serve already.
export const REDRAWS = 500;

const drawFresh = (generate, request, config, asked, budget) => {
  let drawn;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      drawn = drawTask(generate, request, config, drawn ? { refusals: 1 } : budget);
    } catch (error) {
      if (!drawn || !(error instanceof Refused)) throw error;
    }
    if (!drawn) break;
    if (!asked.has(drawn.text)) break;
    if (--budget.redraws < 0) break;
  }
  if (drawn) asked.add(drawn.text);
  return drawn;
};

// The tasks a request asks for. Task i of a count is the task a request for
// seed + i would give, which a redraw would break, so a seeded quiz can
// repeat a task. Throws when a task cannot be drawn.
const drawTasks = (generate, request, config) => {
  const tasks = [];
  const asked = new Set();
  const budget = { redraws: REDRAWS, refusals: REFUSALS_IN_ALL };
  for (let i = 0; i < (request.count ?? 1); i++) {
    let drawn;
    try {
      drawn = request.seed === undefined
        ? drawFresh(generate, request, config, asked, budget)
        : drawTask(generate, request, config, budget, (request.seed + i) % (SEED_MAX + 1));
    } catch (error) {
      // The generator's message, that no task of this length can be built, is
      // wrong once one has been. One task alone never uses the budget up, so
      // without a length of the request's own that is known when it is gone.
      const built = request.length === undefined ? budget.refusals <= 0 : i > 0;
      if (!(error instanceof Refused) || !built) throw error;
      throw new Refused(`only ${i} of the ${request.count} tasks could be built, as most draws with these options are refused, so ask for a smaller count`, { cause: error.cause });
    }
    if (!drawn) throw new Error(`no sound task in ${ATTEMPTS} attempts`);
    tasks.push(drawn.task);
  }
  return tasks;
};

const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT_TYPE = 'text/plain; charset=utf-8';

// The API is public and carries no credentials, so any page may read it, and
// an error as well as an answer, or a script could not show why it failed.
// nosniff because a plain-text answer repeats a value from the request, and
// no policy because an answer loads nothing and runs nothing.
const EVERY_ANSWER = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'ETag, Allow',
  'Content-Security-Policy': "default-src 'none'",
  'X-Content-Type-Options': 'nosniff',
};

const send = (res, status, type, body, headers) => {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    ...EVERY_ANSWER,
    ...headers,
  });
  res.end(body);
};

// The path of a request target, without its query string. A proxy names the
// target in full, as http://host/gen, and means the same path.
const pathOf = (url) => {
  const at = url.indexOf('?');
  return (at === -1 ? url : url.slice(0, at)).replace(/^https?:\/\/[^/]*/i, '') || '/';
};

// One line per answer on stdout, for a log collector. The query string is left
// out, since a parameter is not something a log should keep; a request that
// ends before its answer is complete is logged as aborted.
// Printed when the answer is written, or as aborted when the connection closes
// first. Not on close alone: a stop exits once the connections have closed, and
// a response's close event can come after that.
const logAnswer = (method, path, res, began) => {
  let printed = false;
  const print = (status) => {
    if (printed) return;
    printed = true;
    const took = Number(process.hrtime.bigint() - began) / 1e6;
    console.log(`${method} ${path} ${status} ${took.toFixed(1)} ms`);
  };
  res.on('finish', () => print(res.statusCode));
  res.on('close', () => print('aborted'));
};

const logAccess = (req, res) => logAnswer(req.method, pathOf(req.url), res, process.hrtime.bigint());

export const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

const ALLOWED = 'GET, HEAD, OPTIONS';

// What a server keeps of the seeded answers it has given. A seed names the
// same tasks for as long as the server and the generator stay as they are, so
// asking again needs no drawing, no checking and no rendering. The bytes are
// those of the bodies, which are at most about 13 000 each.
export const CACHE_BYTES = 4 * 2 ** 20;

// What an entry takes on the heap beyond the characters of its strings: the
// headers of the strings, the objects that hold them and the map slot, with
// the room a map keeps free as it grows. Measured at about 300 bytes for a
// short answer.
const ENTRY_OVERHEAD = 320;

// What a seeded answer costs the cache: its key, its body and tag, and the
// compressed body once there is one. Counting the body alone let a flood of
// one-line answers fill the heap to many times CACHE_BYTES.
const costOf = (key, entry) => key.length + entry.body.length + entry.etag.length
  + (entry.gzip?.length ?? 0) + ENTRY_OVERHEAD;

// How long a client or a cache in between may reuse a seeded answer, or the
// description, without asking. Upgrading samathgen can change what a seed
// names, so not for ever.
const HOUR_CACHE_CONTROL = 'public, max-age=3600';

// Below this a body is not worth compressing: it already fits a packet.
const GZIP_FROM = 1024;
const GZIPPED = { 'Content-Encoding': 'gzip' };
const VARY = 'Accept, Accept-Encoding';

// The weight an Accept-Encoding header gives a coding, undefined when it does not list it.
const codingWeight = (header, coding) => {
  for (const part of header.split(',')) {
    const [name, ...params] = part.split(';');
    if (name.trim().toLowerCase() !== coding) continue;
    const q = params.map((param) => param.trim().toLowerCase()).find((param) => param.startsWith('q='));
    return q === undefined ? 1 : weightOf(q);
  }
  return undefined;
};

// Whether an Accept-Encoding header lists gzip with a q above 0, and does not ask
// for the bytes as they are, which it calls identity, ahead of it.
const acceptsGzip = (header) => {
  if (header === undefined) return false;
  const gzip = codingWeight(header, 'gzip') ?? 0;
  return gzip > 0 && gzip >= (codingWeight(header, 'identity') ?? 0);
};

const etagOf = (body) => `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;

// Whether an If-None-Match header names this tag, weak or not, or anything.
const matches = (header, etag) => header !== undefined
  && header.split(',').some((tag) => {
    const named = tag.trim().replace(/^W\//, '');
    return named === '*' || named === etag;
  });

// The generator refuses some draws, so a length is drawn with each of this many
// seeds, and it is taken to be one the generator cannot build only when none of
// them is built. Seeded draws give the same answer on every start.
const CHECK_DRAWS = 500;

const lengthsOf = ({ lengthFrom, lengthTo }) => {
  const lengths = [];
  for (let length = Math.min(lengthFrom, lengthTo); length <= Math.max(lengthFrom, lengthTo); length++) lengths.push(length);
  return lengths;
};

// The options a request that names none of its own is drawn with.
const optionsOf = (config) => {
  const options = { brackets: config.brackets, negatives: config.negatives };
  if (config.answers) options.answer = [config.answers.min, config.answers.max];
  if (config.operators) options.operators = symbolsOf(config.operators);
  if (config.max !== undefined) options.max = config.max;
  return options;
};

// The reason the generator gives for the first of `lengths` that none of
// CHECK_DRAWS draws with `options` is built, or undefined when each can be.
const unbuildable = (generate, lengths, options) => {
  const generator = refusing(generate);
  for (const length of lengths) {
    let reason;
    let drawn = false;
    for (let seed = 0; seed < CHECK_DRAWS && !drawn; seed++) {
      try {
        drawn = drawSound(generator, length, { ...options, seed }) !== null;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        reason = error.message;
      }
    }
    if (!drawn) return reason ?? `no task of ${length} terms can be drawn with these settings`;
  }
  return undefined;
};

// An answer range from the environment is served only when the generator can
// build a task in it, with the other settings of the server, at every length a
// request without a length can draw. One it cannot build is left out, as an
// unusable setting is, rather than making every such request a 400.
const usableAnswers = (config, generate) => {
  if (config.answers === undefined) return config;
  return unbuildable(generate, lengthsOf(config), optionsOf(config)) ? { ...config, answers: undefined } : config;
};

// A request without a length draws one from lengthFrom to lengthTo, so a length
// in that range the generator cannot build with the other settings would make
// such requests a 400 or a 500. Returns the reason for the first one that it
// cannot build, or undefined when every length can be built.
export const unbuildableLength = (config, generate = mathGen) => {
  const usable = usableAnswers(config, generate);
  return unbuildable(generate, lengthsOf(usable), optionsOf(usable));
};

// A line for each setting that is given but not taken as it is given, saying
// what the server uses in its place. A server that starts on a setting it does
// not take would otherwise hand a class that counts within 20 larger numbers
// without a word. A blank setting is the same as none. `operators` is not
// here, as the server does not start on one it cannot read.
export const settingNotes = (env, generate = mathGen) => {
  const config = readConfig(env);
  const given = (name) => env[name] !== undefined && env[name] !== '';
  const notes = [];
  const check = (name, rule, taken, used) => {
    if (given(name) && !taken) notes.push(`${complaint(name, rule, env[name])}, so ${used}`);
  };
  const oneOf = (name, ...values) => values.includes(env[name]);
  check('PORT', 'a whole number from 1 to 65535', wholeSetting(env.PORT) === config.port, `the port is ${config.port}`);
  for (const name of ['lengthFrom', 'lengthTo']) {
    check(name, `a whole number from ${LENGTH_MIN} to ${LENGTH_MAX}`, wholeSetting(env[name]) === config[name], `it is ${config[name]}`);
  }
  check('brackets', 'true, false or never', oneOf('brackets', 'true', 'false', 'never'), 'it is false');
  check('negatives', 'true or false', oneOf('negatives', 'true', 'false'), 'it is true');
  check('accessLog', 'true or false', oneOf('accessLog', 'true', 'false'), 'it is false');
  check('max', `a whole number from ${MAX_LEAST} to ${MAX_MOST}`, config.max !== undefined, `it is ${MAX_MOST}`);
  const ends = ['answerMin', 'answerMax'].filter(given);
  if (ends.length === 1) {
    notes.push(`${ends[0]} needs ${ends[0] === 'answerMin' ? 'answerMax' : 'answerMin'} as well, so it is ignored`);
  } else if (ends.length === 2 && config.answers === undefined) {
    const { error } = readRequest({ answerMin: env.answerMin, answerMax: env.answerMax }, config, false);
    notes.push(`${error}, so answerMin and answerMax are ignored`);
  } else if (ends.length === 2 && usableAnswers(config, generate).answers === undefined) {
    notes.push(`${unbuildable(generate, lengthsOf(config), optionsOf(config))}, so answerMin and answerMax are ignored`);
  }
  return notes;
};

// `generate` is mathGen unless a test hands in something else. What comes
// back is a plain http.Server, not yet listening.
export const createApp = (config, generate = mathGen, timeouts = {}) => {
  config = usableAnswers(config, generate);
  const cache = createCache(CACHE_BYTES, costOf);
  const spec = JSON.stringify(buildSpec({
    version,
    lengthMin: LENGTH_MIN,
    lengthMax: LENGTH_MAX,
    countMax: COUNT_MAX,
    seedMax: SEED_MAX,
    operatorNames: Object.keys(OPERATOR_NAMES),
    maxLeast: MAX_LEAST,
    maxMost: MAX_MOST,
    answerLeast: ANSWER_LEAST,
    answerLimit: ANSWER_LIMIT,
    answerSpan: ANSWER_SPAN,
    defaultRange: DEFAULT_RANGE,
    redraws: REDRAWS,
    cacheControl: HOUR_CACHE_CONTROL,
    config,
  }));

  const specTag = etagOf(spec);
  // Compressed once, here, for it never changes while the server runs.
  const specGzip = Uint8Array.from(gzipSync(spec));
  const specGzipTag = `${specTag.slice(0, -1)}-gzip"`;
  const generator = refusing(generate);

  const gen = (req, res, query) => {
    const asText = wantsText(query, req.headers.accept);
    const type = asText ? TEXT_TYPE : JSON_TYPE;
    // The format depends on the Accept header unless `c` is given, and the
    // encoding on Accept-Encoding, which a cache between here and the client
    // has to know.
    const answer = (status, body, headers) => send(res, status, type, body, { Vary: VARY, ...headers });
    // An error comes in the format the request asked for, as the bare
    // message for c=true and as {"error": "..."} otherwise.
    const fail = (status, message) => answer(status, asText ? message : JSON.stringify({ error: message }));
    const request = readRequest(query, config, asText);
    if (request.error) {
      fail(400, request.error);
      return;
    }

    const render = (tasks) => {
      const shown = request.working ? tasks.map((task) => ({ ...task, working: workingOf(task.task) })) : tasks;
      if (request.count === undefined) return asText ? cliLine(tasks[0]) : JSON.stringify(shown[0]);
      return asText ? `${tasks.map(cliLine).join('\n')}\n` : JSON.stringify(shown);
    };
    const key = request.seed === undefined ? undefined : [
      asText, request.length, request.brackets, request.negatives, request.operators, request.max, request.count, request.seed,
      request.answers?.min, request.answers?.max, request.working,
    ].join();
    let entry = key === undefined ? undefined : cache.get(key);
    if (entry === undefined) {
      try {
        const body = render(drawTasks(generator, request, config));
        entry = { body, etag: key === undefined ? undefined : etagOf(body) };
      } catch (error) {
        if (error instanceof Refused) {
          // A TypeError means the server asked wrongly, which is worth a line
          // in the log; a RangeError is a combination the client can change.
          if (error.cause instanceof TypeError) console.error('mathGen refused the options:', error);
          fail(400, error.message);
          return;
        }
        // keep the stack trace out of the reply
        console.error('mathGen failed:', error);
        fail(500, 'could not generate a task');
        return;
      }
      if (key !== undefined) cache.set(key, entry);
    }

    // Compressed once for a seeded answer, which is asked for again, and fast
    // for the others. A compressed body is a different representation, so it
    // has a tag of its own.
    const packed = entry.body.length >= GZIP_FROM && acceptsGzip(req.headers['accept-encoding']);
    if (key === undefined) {
      // Every unseeded answer is new; nothing may hold on to it.
      answer(200, packed ? gzipSync(entry.body, { level: 1 }) : entry.body, {
        'Cache-Control': 'no-store',
        ...(packed && GZIPPED),
      });
      return;
    }
    if (packed && entry.gzip === undefined) {
      // gzipSync returns a view into a 64 KB buffer that other outputs share,
      // which a cached view would keep alive whole; a plain copy keeps only its
      // own bytes (a Buffer copy is carved from a shared pool again).
      entry.gzip = Uint8Array.from(gzipSync(entry.body));
      // Stored again so that the cache charges for the compressed copy.
      cache.set(key, entry);
    }
    const body = packed ? entry.gzip : entry.body;
    const etag = packed ? `${entry.etag.slice(0, -1)}-gzip"` : entry.etag;
    const headers = { ETag: etag, 'Cache-Control': HOUR_CACHE_CONTROL, ...(packed && GZIPPED) };
    if (matches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, { Vary: VARY, ...EVERY_ANSWER, ...headers });
      res.end();
    } else {
      answer(200, body, headers);
    }
  };

  const routes = new Map(Object.entries({
    '/': (req, res) => send(res, 200, TEXT_TYPE, 'Hello World'),
    '/healthz': (req, res) => send(res, 200, JSON_TYPE, '{"ok":true}', { 'Cache-Control': 'no-store' }),
    '/openapi.json': (req, res) => {
      const packed = acceptsGzip(req.headers['accept-encoding']);
      const etag = packed ? specGzipTag : specTag;
      const headers = { ETag: etag, 'Cache-Control': HOUR_CACHE_CONTROL, Vary: 'Accept-Encoding', ...(packed && GZIPPED) };
      if (matches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { ...EVERY_ANSWER, ...headers });
        res.end();
      } else {
        send(res, 200, JSON_TYPE, packed ? specGzip : spec, headers);
      }
    },
    '/gen': (req, res) => gen(req, res, readQuery(req.url)),
  }));

  const handle = (req, res) => {
    // A letter, digit, - . _ or ~ written as %XX is the character itself, and
    // the escape of anything else, such as %2F, is left for the 404.
    let path = pathOf(req.url).replace(/%([0-9a-f]{2})/gi, (escape, hex) => {
      const character = String.fromCharCode(parseInt(hex, 16));
      return /[A-Za-z0-9._~-]/.test(character) ? character : escape;
    }).toLowerCase();
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    const route = routes.get(path);
    if (req.method === 'OPTIONS' && req.url === '*') {
      // The asterisk form asks about the server as a whole rather than a path.
      res.writeHead(204, { Allow: ALLOWED, ...EVERY_ANSWER });
      res.end();
    } else if (!route) {
      send(res, 404, JSON_TYPE, '{"error":"not found"}');
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      route(req, res);
    } else if (req.method === 'OPTIONS') {
      // A browser asks first when a request carries headers of its own, and
      // is told it may send whichever it named.
      res.writeHead(204, {
        Allow: ALLOWED,
        ...EVERY_ANSWER,
        'Access-Control-Allow-Methods': ALLOWED,
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] ?? 'Accept',
        'Access-Control-Max-Age': '86400',
        Vary: 'Access-Control-Request-Headers',
      });
      res.end();
    } else {
      send(res, 405, JSON_TYPE, '{"error":"method not allowed"}', { Allow: ALLOWED });
    }
  };

  // The last answer each connection still has to write. A client may send its next
  // request before it has read the answer to the one before, and an answer that is
  // written past Node, which keeps the order of its own, has to wait for that one.
  const unwritten = new WeakMap();
  const queue = ({ socket }, res) => {
    unwritten.set(socket, res);
    res.on('finish', () => {
      if (unwritten.get(socket) === res) unwritten.delete(socket);
    });
  };
  const afterAnswers = (socket, next) => {
    const last = unwritten.get(socket);
    if (last === undefined) next();
    else last.on('finish', next);
  };

  // Node answers an HTTP/1.1 request without a Host header with a bare 400 before
  // any handler sees it, so it is asked not to and the check is made here, where
  // the answer is the JSON error with its CORS header and has its log line.
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    queue(req, res);
    if (config.accessLog) logAccess(req, res);
    if (req.httpVersion === '1.1' && req.headers.host === undefined) {
      send(res, 400, JSON_TYPE, '{"error":"bad request"}', { Connection: 'close' });
      return;
    }
    try {
      handle(req, res);
    } catch (error) {
      console.error('request failed:', error);
      if (!res.headersSent) send(res, 500, JSON_TYPE, '{"error":"internal error"}');
      else res.destroy();
    }
  });
  // A refused connection is ended from this side once its answer is written, but
  // stays open until the client ends its own, which one that never does would put
  // off for good. So it is cut after as long as an idle connection is kept.
  const cutLater = (socket) => {
    const cut = setTimeout(() => socket.destroy(), server.keepAliveTimeout);
    socket.on('close', () => clearTimeout(cut));
  };

  // A CONNECT gets the 405 that any other method the server does not take gets,
  // and its socket is closed once that is written. A client that resets the
  // connection first makes that write fail, and nothing else listens to the
  // socket, so an error on it closes the socket here. An answer before it may have
  // closed the connection, and then there is nothing to answer on.
  server.on('connect', (req, socket) => {
    socket.on('error', () => socket.destroy());
    // Node reads nothing more from this socket, so the client's end would go unseen.
    socket.resume();
    cutLater(socket);
    afterAnswers(socket, () => {
      if (!socket.writable) return;
      const res = new http.ServerResponse(req);
      if (config.accessLog) logAccess(req, res);
      res.assignSocket(socket);
      res.on('finish', () => socket.end());
      send(res, 405, JSON_TYPE, '{"error":"method not allowed"}', { Allow: ALLOWED, Connection: 'close' });
    });
  });
  // An Expect header other than 100-continue is answered by Node with a bare
  // 417 and no request event, so it gets the JSON error and its log line here.
  server.on('checkExpectation', (req, res) => {
    queue(req, res);
    if (config.accessLog) logAccess(req, res);
    send(res, 417, JSON_TYPE, '{"error":"expectation failed"}');
  });
  // A request the parser refuses, a head over 16 KB, one that is not HTTP or one
  // that runs past a timeout, gets the JSON error the other refusals get, with
  // the CORS header, so a page on another origin can read why. Node would
  // otherwise send a bare status line. A socket that has already carried an
  // answer, such as a request whose body stalls after its 405, gets no second one,
  // and is ended once the requests ahead of the refused one have their answers.
  // Such an answer has no method or path to log, so its line has dashes in
  // their place and its time runs from the connection, which the timeouts count from.
  //
  // What the client goes on sending, as the rest of a head over the limit, is
  // refused again piece by piece and is left alone: closing the socket on it
  // would reset the connection, and the client could lose the answer.
  const refused = new WeakSet();
  const connected = new WeakMap();
  if (config.accessLog) server.on('connection', (socket) => connected.set(socket, process.hrtime.bigint()));
  server.on('clientError', (error, socket) => {
    if (refused.has(socket)) return;
    refused.add(socket);
    socket.on('error', () => socket.destroy());
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    cutLater(socket);
    if (socket.bytesWritten > 0) {
      afterAnswers(socket, () => socket.end());
      return;
    }
    const status = { HPE_HEADER_OVERFLOW: 431, ERR_HTTP_REQUEST_TIMEOUT: 408 }[error.code] ?? 400;
    const res = new http.ServerResponse({ method: 'GET', httpVersionMajor: 1, httpVersionMinor: 1 });
    res.assignSocket(socket);
    res.on('finish', () => socket.end());
    if (config.accessLog) logAnswer('-', '-', res, connected.get(socket));
    send(res, status, JSON_TYPE, JSON.stringify({ error: http.STATUS_CODES[status].toLowerCase() }), { Connection: 'close' });
  });
  server.requestTimeout = timeouts.request ?? REQUEST_TIMEOUT_MS;
  server.headersTimeout = timeouts.headers ?? HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = timeouts.keepAlive ?? KEEP_ALIVE_TIMEOUT_MS;
  server.connectionsCheckingInterval = timeouts.check ?? CHECK_INTERVAL_MS;
  return server;
};
