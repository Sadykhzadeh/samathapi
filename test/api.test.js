import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { mathGen } from 'samathgen';
import { COUNT_MAX, MAX_LEAST, MAX_MOST, REFUSALS, REFUSALS_IN_ALL, SEED_MAX, createApp, drawOptions, drawSound, readConfig, settingNotes, unbuildableLength } from '../app.js';
import { evaluate } from '../evaluate.js';

// "<task> <opt1>,<opt2>,<opt3>,<opt4> <answer>", which SaMathCLI splits on
// spaces and commas.
const CLI_LINE = /^[-0-9()*/+]+ -?[0-9]+(,-?[0-9]+){3} -?[0-9]+$/;

const listen = (app) => new Promise((resolve) => {
  const server = app.listen(0, '127.0.0.1', () => {
    resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
  });
});

let server;
let base;

before(async () => {
  ({ server, base } = await listen(createApp(readConfig({}))));
});

after(() => server.close());

test('GET / answers plain text', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/plain/);
  assert.equal(await res.text(), 'Hello World');
});

test('GET /healthz says it is up', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('GET /gen returns a task with four options, one of them the answer', async () => {
  for (let i = 0; i < 50; i++) {
    const res = await fetch(`${base}/gen`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    const { task, answer, quizOptions } = await res.json();
    assert.ok(Array.isArray(task) && task.length > 0);
    assert.equal(typeof answer, 'number');
    assert.equal(quizOptions.length, 4);
    assert.ok(quizOptions.includes(answer), `${answer} not in ${quizOptions}`);
  }
});

test('GET /gen?c=true is the line SaMathCLI parses', async () => {
  for (let i = 0; i < 50; i++) {
    const res = await fetch(`${base}/gen?c=true`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/plain/);
    assert.match(await res.text(), CLI_LINE);
  }
});

test('only c=true asks for the CLI line', async () => {
  for (const c of ['false', '1', 'TRUE', '']) {
    const res = await fetch(`${base}/gen?c=${c}`);
    assert.match(res.headers.get('content-type'), /^application\/json/, `c=${c}`);
  }
});

test('a generator that throws is a 500 in the format asked for, not a stack trace', async (t) => {
  t.mock.method(console, 'error', () => {});
  const failing = await listen(createApp(readConfig({}), () => {
    throw new Error('boom');
  }));
  try {
    const res = await fetch(`${failing.base}/gen`);
    assert.equal(res.status, 500);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(await res.json(), { error: 'could not generate a task' });
    const cli = await fetch(`${failing.base}/gen?c=true&count=3`);
    assert.equal(cli.status, 500);
    assert.match(cli.headers.get('content-type'), /^text\/plain/);
    assert.equal(await cli.text(), 'could not generate a task');
  } finally {
    failing.server.close();
  }
});

test('options the generator refuses are a 400 with its message, never a 500', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const refusals = [
    [() => { throw new TypeError('unknown option "negative", did you mean negatives?'); }, 'unknown option "negative", did you mean negatives?'],
    [() => { throw new RangeError('no task of 3 terms evaluating to 0 can be built from * /'); }, 'no task of 3 terms evaluating to 0 can be built from * /'],
  ];
  for (const [generate, message] of refusals) {
    const app = await listen(createApp(readConfig({}), generate));
    try {
      for (const query of ['', '?seed=3', '?count=4']) {
        const res = await fetch(`${app.base}/gen${query}`);
        assert.equal(res.status, 400, `${message} ${query}`);
        assert.match(res.headers.get('content-type'), /^application\/json/);
        assert.deepEqual(await res.json(), { error: message });
      }
      const cli = await fetch(`${app.base}/gen?c=true&count=4`);
      assert.equal(cli.status, 400);
      assert.match(cli.headers.get('content-type'), /^text\/plain/);
      assert.equal(await cli.text(), message);
      assert.equal((await fetch(`${app.base}/gen?seed=3`)).headers.get('etag'), null, 'a refusal is not kept');
    } finally {
      app.server.close();
    }
  }
  // Only the TypeError says the server itself asked wrongly: it is logged on
  // each of the five requests it answered, the RangeError on none.
  assert.equal(logged.mock.callCount(), 5);
});

test('every task served works out to its answer', () => {
  // samathgen 0.1.3 got about 3% of these wrong on its own, and wrote
  // another few percent as "3*-1*3+20"; 1.0 gets none of them wrong.
  for (const brackets of [false, true]) {
    for (let i = 0; i < 20000; i++) {
      const { result: { task, answer, quizOptions } } = drawSound(mathGen, 2 + (i % 3), { brackets, quizMode: true, seed: i });
      const text = task.join('');
      assert.equal(evaluate(text), answer, `${text} served as ${answer}`);
      assert.ok(quizOptions.includes(answer));
    }
  }
});

test('the longest tasks are served as surely as the shortest', async () => {
  // 12 terms is the longest a request can ask for. samathgen 0.1.3 got only
  // about one such task in ten right, so a whole quiz of them took plenty of
  // redraws.
  for (const query of ['length=12', 'length=12&brackets=true', 'length=11', 'length=10']) {
    const res = await fetch(`${base}/gen?c=true&count=${COUNT_MAX}&${query}`);
    assert.equal(res.status, 200, query);
    const lines = (await res.text()).slice(0, -1).split('\n');
    assert.equal(lines.length, COUNT_MAX, query);
    for (const line of lines) assert.match(line, CLI_LINE, query);
  }
});

test('a wrong task is drawn again rather than served', async () => {
  const tasks = [
    { task: [7, '*', 2, '-', 1, '*', 2], answer: 14, quizOptions: [14, 12, 13, 15] },
    { task: [3, '*', -1, '+', 20], answer: 17, quizOptions: [17, 12, 13, 15] },
    { task: [2, '+', 3], answer: 5, quizOptions: [5, 2, 3, 4] },
  ];
  let call = 0;
  const app = await listen(createApp(readConfig({}), () => tasks[call++]));
  try {
    const line = await (await fetch(`${app.base}/gen?c=true`)).text();
    assert.match(line, /^2\+3 -?[0-9]+(,-?[0-9]+){3} 5$/);
    assert.equal(call, 3);
  } finally {
    app.server.close();
  }
});

test('where the answer falls among the options gives nothing away', async () => {
  // samathgen 0.1.3 never made the answer the smallest or the largest of its
  // options, so picking either middle one was right half the time.
  const ranks = [0, 0, 0, 0];
  for (let i = 0; i < 20; i++) {
    for (const { answer, quizOptions } of await (await fetch(`${base}/gen?count=${COUNT_MAX}`)).json()) {
      assert.equal(new Set(quizOptions).size, 4, `${quizOptions}`);
      assert.ok(quizOptions.includes(answer), `${answer} not in ${quizOptions}`);
      assert.ok(quizOptions.every((o) => Math.abs(o - answer) <= 5), `${quizOptions} for ${answer}`);
      assert.ok(quizOptions.every((o) => o >= 10 && o <= 20), `${quizOptions} outside 10..20`);
      ranks[quizOptions.filter((o) => o < answer).length]++;
    }
  }
  for (const count of ranks) assert.ok(Math.abs(count - 500) < 100, `ranks ${ranks}`);

  // And for every shape the four can take, not only on average, for an
  // answer outside the 10..20 samathgen draws from.
  const byShape = new Map();
  for (let i = 0; i < 40000; i++) {
    const options = drawOptions(40);
    const sorted = [...options].sort((a, b) => a - b);
    const shape = sorted.map((o) => o - sorted[0]).join(',');
    if (!byShape.has(shape)) byShape.set(shape, [0, 0, 0, 0]);
    byShape.get(shape)[sorted.indexOf(40)]++;
  }
  assert.equal(byShape.size, 10);
  for (const [shape, counts] of byShape) {
    const expected = counts.reduce((a, b) => a + b) / 4;
    for (const count of counts) {
      assert.ok(Math.abs(count - expected) < expected * 0.2, `${shape}: ${counts}`);
    }
  }
});

test('knowing every answer is from 10 to 20 gives nothing away either', () => {
  // A pupil who had noticed could rule out 6, 7 and 8 against 10, and with
  // options around the answer alone guessed right 34% of the time.
  const bySet = new Map();
  for (let answer = 10; answer <= 20; answer++) {
    for (let i = 0; i < 60000; i++) {
      const set = drawOptions(answer).sort((a, b) => a - b).join(',');
      if (!bySet.has(set)) bySet.set(set, new Map());
      bySet.get(set).set(answer, (bySet.get(set).get(answer) ?? 0) + 1);
    }
  }
  // Every four numbers from 10 to 20 that fit in six in a row turn up, and
  // whichever four a pupil sees, each was the answer as often as the others.
  assert.equal(bySet.size, 65);
  for (const [set, answers] of bySet) {
    const numbers = set.split(',').map(Number);
    assert.ok(numbers.every((n, i) => n >= 10 && n <= 20 && n > (numbers[i - 1] ?? 0)), set);
    assert.ok(numbers[3] - numbers[0] <= 5, set);
    assert.deepEqual([...answers.keys()].sort((a, b) => a - b), numbers, set);
    const counts = [...answers.values()];
    const expected = counts.reduce((a, b) => a + b) / 4;
    for (const count of counts) {
      assert.ok(Math.abs(count - expected) < expected * 0.25, `${set}: ${counts}`);
    }
  }
});

test('a generator that never gets it right is a 500, not a wrong task', async (t) => {
  t.mock.method(console, 'error', () => {});
  const wrong = { task: [2, '+', 2], answer: 5, quizOptions: [5, 4, 3, 2] };
  const app = await listen(createApp(readConfig({}), () => wrong));
  try {
    const res = await fetch(`${app.base}/gen?c=true`);
    assert.equal(res.status, 500);
  } finally {
    app.server.close();
  }
});

test('the configured length range is what the generator is asked for', async () => {
  const asked = [];
  const spy = (length) => {
    asked.push(length);
    return { task: [1, '+', 1], answer: 2, quizOptions: [1, 2, 3, 4] };
  };
  const app = await listen(createApp(readConfig({ lengthFrom: '5', lengthTo: '3' }), spy));
  try {
    for (let i = 0; i < 60; i++) await (await fetch(`${app.base}/gen`)).text();
  } finally {
    app.server.close();
  }
  assert.deepEqual([...new Set(asked)].sort(), [3, 4, 5]);
});

const spyApp = async (env = {}) => {
  const asked = [];
  let calls = 0;
  // A different task every call, so none of them is drawn again as a repeat.
  const spy = (length, options) => {
    asked.push({ length, brackets: options.brackets, negatives: options.negatives });
    calls++;
    return { task: [calls, '+', 1], answer: calls + 1, quizOptions: [1, 2, 3, 4] };
  };
  return { ...(await listen(createApp(readConfig(env), spy))), asked };
};

test('a request can ask for its own length and brackets', async () => {
  const app = await spyApp({ lengthFrom: '2', lengthTo: '3' });
  try {
    for (const [query, expected] of [
      ['length=7', { length: 7, brackets: false, negatives: true }],
      ['length=12&brackets=true', { length: 12, brackets: true, negatives: true }],
      ['length=2&brackets=false&c=true', { length: 2, brackets: false, negatives: true }],
      ['length=5&negatives=false', { length: 5, brackets: false, negatives: false }],
    ]) {
      const res = await fetch(`${app.base}/gen?${query}`);
      assert.equal(res.status, 200, query);
      await res.text();
      assert.deepEqual(app.asked.pop(), expected, query);
    }
  } finally {
    app.server.close();
  }
});

test('brackets=never reaches the generator as it is, and true and false as booleans', async () => {
  const app = await spyApp({ brackets: 'true' });
  try {
    for (const [value, expected] of [['never', 'never'], ['true', true], ['false', false]]) {
      await (await fetch(`${app.base}/gen?brackets=${value}`)).text();
      assert.equal(app.asked.pop().brackets, expected, value);
    }
  } finally {
    app.server.close();
  }
});

// Whether a task puts anything but one negative number inside a bracket.
const hasGroup = (task) => task.some((piece, i) => piece === '(' && !(task[i + 1] < 0 && task[i + 2] === ')'));

test('brackets=never leaves out every group, and false does not', async () => {
  for (const query of ['', 'length=3', 'length=6', 'length=12']) {
    for (const negatives of ['true', 'false']) {
      const tasks = await (await fetch(`${base}/gen?brackets=never&negatives=${negatives}&count=${COUNT_MAX}&${query}`)).json();
      for (const { task, answer } of tasks) {
        assert.equal(hasGroup(task), false, task.join(''));
        if (negatives === 'false') assert.equal(task.includes('('), false, task.join(''));
        assert.equal(evaluate(task.join(''), { negatives: negatives === 'true' }), answer, task.join(''));
      }
    }
  }
  // Without the word, a bracket is still put where the order of working needs
  // one, which is why 'never' is a value of its own.
  const tasks = await (await fetch(`${base}/gen?brackets=false&length=4&count=${COUNT_MAX}`)).json();
  assert.ok(tasks.filter(({ task }) => hasGroup(task)).length > 20);
});

test('operators reach the generator as symbols in its own order, and without them nothing is said', async () => {
  const seen = [];
  const app = await listen(createApp(readConfig({}), (length, options) => {
    seen.push(options);
    return { task: [seen.length, '+', 1], answer: seen.length + 1, quizOptions: [] };
  }));
  try {
    for (const operators of ['divide,add', 'multiply', 'add,subtract,multiply,divide']) {
      await (await fetch(`${app.base}/gen?operators=${operators}`)).text();
    }
    await (await fetch(`${app.base}/gen`)).text();
  } finally {
    app.server.close();
  }
  assert.deepEqual(seen.map((options) => options.operators), [['+', '/'], ['*'], ['+', '-', '*', '/'], undefined]);
  assert.ok(!('operators' in seen[3]));
});

test('a task uses only the operators the request names, and still works out', async () => {
  const symbols = { add: '+', subtract: '-', multiply: '*', divide: '/' };
  for (const names of [['add'], ['subtract'], ['multiply'], ['divide'], ['add', 'subtract'], ['multiply', 'divide'], ['add', 'multiply'], ['subtract', 'divide']]) {
    for (const length of [2, 3, 5]) {
      const query = `operators=${names.join(',')}&length=${length}`;
      const res = await fetch(`${base}/gen?${query}&count=${COUNT_MAX}`);
      assert.equal(res.status, 200, query);
      for (const { task, answer } of await res.json()) {
        const used = new Set(task.filter((piece) => typeof piece === 'string' && piece !== '(' && piece !== ')'));
        for (const symbol of used) assert.ok(names.some((name) => symbols[name] === symbol), `${task.join('')} for ${query}`);
        assert.equal(evaluate(task.join('')), answer, task.join(''));
        assert.ok(answer >= 10 && answer <= 20, `${answer} for ${query}`);
      }
    }
  }
});

test('the same operators in another order are the same request', async () => {
  const text = async (operators) => (await fetch(`${base}/gen?seed=12&count=10&length=3&operators=${operators}`)).text();
  assert.equal(await text('add,divide'), await text('divide,add'));
  assert.notEqual(await text('add,divide'), await text('add,multiply'));
});

test('operators it cannot honour are a 400 that says why', async () => {
  const app = await spyApp();
  try {
    const rule = 'some of add, subtract, multiply and divide, separated by commas, not';
    for (const [query, error] of [
      ['operators=plus', `operators must be ${rule} "plus"`],
      ['operators=', `operators must be ${rule} ""`],
      ['operators=add,', `operators must be ${rule} "add,"`],
      ['operators=add,,subtract', `operators must be ${rule} "add,,subtract"`],
      ['operators=Add', `operators must be ${rule} "Add"`],
      ['operators=%2B', `operators must be ${rule} "+"`],
      ['operators=add%20subtract', `operators must be ${rule} "add subtract"`],
      ['operators=constructor', `operators must be ${rule} "constructor"`],
      ['operators=add,add', 'operators names add twice, name it once'],
      ['operators=add&operators=divide', 'operators was sent 2 times, send it once'],
    ]) {
      assert.equal(await badRequest(app, query), error, query);
    }
    assert.equal(app.asked.length, 0, 'the generator was called for a bad request');
  } finally {
    app.server.close();
  }
});

test('operators that cannot make a task together with the rest are a 400 from the generator', async () => {
  // Divide alone, with no brackets to put a divisor in, runs out of room.
  for (const query of ['operators=divide&brackets=never&length=12', 'operators=add&max=10&negatives=false&length=12']) {
    const res = await fetch(`${base}/gen?${query}&c=true`);
    assert.equal(res.status, 400, query);
    assert.match(await res.text(), /^no task of 12 terms evaluating to /, query);
  }
  assert.equal((await fetch(`${base}/gen?operators=divide&length=12`)).status, 200, 'with brackets it can');
});

test('options that build a task from one draw and not from the next are served', async () => {
  // At most half of the draws of each of these are refused, so a quiz of 20 nearly always holds one.
  for (const query of [
    'operators=divide&brackets=never&negatives=false&max=100&length=4',
    'operators=subtract&brackets=never&negatives=false&max=20&length=7',
  ]) {
    const quiz = await fetch(`${base}/gen?${query}&count=20`);
    assert.equal(quiz.status, 200, query);
    assert.equal((await quiz.json()).length, 20);
    const seeded = await (await fetch(`${base}/gen?${query}&count=20&seed=1`)).json();
    for (const [i, task] of seeded.entries()) {
      const alone = await (await fetch(`${base}/gen?${query}&seed=${1 + i}`)).json();
      assert.deepEqual(alone, task, `task ${i} of ${query}`);
      assert.equal(evaluate(task.task.join(''), { negatives: false }), task.answer);
    }
  }
});

test('a quiz of a few tasks that are refused now and then repeats rather than fails', async () => {
  // Most of the 100 are drawn again for being repeats, and those draws are refused as often as any other.
  const res = await fetch(`${base}/gen?operators=divide&brackets=never&negatives=false&max=100&length=4&count=100`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, 100);
});

test('a refusal is believed after a bounded number of draws', async () => {
  let draws = 0;
  let refusedAhead = Infinity;
  let message;
  const app = await listen(createApp(readConfig({}), (length, options) => {
    if (draws++ % (refusedAhead + 1) < refusedAhead) throw new RangeError('no task can be built');
    return mathGen(length, options);
  }));
  const ask = async (query) => {
    draws = 0;
    const res = await fetch(`${app.base}/gen?${query}`);
    message = (await res.json()).error;
    return [res.status, draws];
  };
  try {
    assert.deepEqual(await ask(''), [400, REFUSALS]);
    assert.equal(message, 'no task can be built');
    assert.deepEqual(await ask('seed=1'), [400, REFUSALS]);
    refusedAhead = REFUSALS - 1;
    assert.deepEqual(await ask('seed=1'), [200, REFUSALS]);
    assert.deepEqual(await ask('seed=1&count=2'), [200, 2 * REFUSALS]);
    const [status, asked] = await ask('seed=1&count=100');
    assert.equal(status, 400);
    assert.ok(asked >= REFUSALS_IN_ALL && asked < REFUSALS_IN_ALL + 10, `${asked} draws`);
    assert.match(message, /^only 5 of the 100 tasks could be built, .* ask for a smaller count$/);
  } finally {
    app.server.close();
  }
});

test('a quiz refused after a task of its length was built does not say that none can be', async () => {
  const app = await listen(createApp(readConfig({}), (length, options) => {
    if (options.seed !== 1) throw new RangeError('no task can be built');
    return mathGen(length, options);
  }));
  const errorOf = async (query) => (await (await fetch(`${app.base}/gen?${query}`)).json()).error;
  try {
    assert.match(await errorOf('seed=1&count=3&length=3'), /^only 1 of the 3 tasks could be built, /);
    assert.equal(await errorOf('seed=2&count=3&length=3'), 'no task can be built');
    // The task that is refused may be of another length than the one that was built.
    assert.equal(await errorOf('seed=1&count=3'), 'no task can be built');
  } finally {
    app.server.close();
  }
});

test('max reaches the generator as a number, and without it nothing is said', async () => {
  const seen = [];
  const app = await listen(createApp(readConfig({}), (length, options) => {
    seen.push(options);
    return { task: [seen.length, '+', 1], answer: seen.length + 1, quizOptions: [] };
  }));
  try {
    await (await fetch(`${app.base}/gen?max=50`)).text();
    await (await fetch(`${app.base}/gen`)).text();
  } finally {
    app.server.close();
  }
  assert.equal(seen[0].max, 50);
  assert.ok(!('max' in seen[1]), 'max is not sent when the request has none');
});

test('max keeps every number, the answer and every option within it', async () => {
  for (const max of [MAX_LEAST, 15, 20, 100]) {
    for (const query of ['length=2', 'length=4', 'length=8&brackets=true', 'length=6&negatives=false', 'length=5&brackets=never']) {
      const res = await fetch(`${base}/gen?max=${max}&count=${COUNT_MAX}&${query}`);
      assert.equal(res.status, 200, `max=${max} ${query}`);
      for (const { task, answer, quizOptions } of await res.json()) {
        const text = task.join('');
        assert.equal(evaluate(text, { negatives: !query.includes('negatives=false') }), answer, text);
        assert.ok(task.every((piece) => typeof piece !== 'number' || Math.abs(piece) <= max), `${text} past ${max}`);
        assert.ok([answer, ...quizOptions].every((n) => Math.abs(n) <= max), `${quizOptions} for ${answer} past ${max}`);
      }
    }
  }
});

test('under a max below 20 the answers are from half of it up to it, and so are the options', async () => {
  for (const [max, low, high] of [[10, 5, 10], [11, 6, 11], [15, 8, 15], [19, 10, 19], [20, 10, 20], [500, 10, 20]]) {
    const seen = new Set();
    for (let i = 0; i < 5; i++) {
      for (const { answer, quizOptions } of await (await fetch(`${base}/gen?max=${max}&count=${COUNT_MAX}&length=3`)).json()) {
        seen.add(answer);
        assert.ok(answer >= low && answer <= high, `${answer} with max=${max}`);
        assert.equal(new Set(quizOptions).size, 4, `${quizOptions}`);
        assert.ok(quizOptions.every((o) => o >= low && o <= high), `${quizOptions} for ${answer} with max=${max}`);
      }
    }
    assert.equal(seen.size, high - low + 1, `every answer from ${low} to ${high} turns up with max=${max}`);
  }
});

test('a max it cannot honour is a 400 that says why', async () => {
  const app = await spyApp();
  try {
    const rule = `max must be a whole number from ${MAX_LEAST} to ${MAX_MOST}, not`;
    for (const [query, error] of [
      [`max=${MAX_LEAST - 1}`, `${rule} "${MAX_LEAST - 1}"`],
      [`max=${MAX_MOST + 1}`, `${rule} "${MAX_MOST + 1}"`],
      ['max=1.5e1', `${rule} "1.5e1"`],
      ['max=-20', `${rule} "-20"`],
      ['max=lots', `${rule} "lots"`],
      ['max=', `${rule} ""`],
      ['max=20&max=30', 'max was sent 2 times, send it once'],
      ['answerMin=5&answerMax=60&max=50', 'answerMax must not be more than max, 60 is more than 50'],
    ]) {
      assert.equal(await badRequest(app, query), error, query);
    }
    assert.equal(app.asked.length, 0, 'the generator was called for a bad request');
    for (const query of [`max=${MAX_LEAST}`, `max=${MAX_MOST}`, 'answerMin=5&answerMax=50&max=50']) {
      assert.equal((await fetch(`${app.base}/gen?${query}`)).status, 200, query);
    }
  } finally {
    app.server.close();
  }
});

test('brackets in the request overrides the config both ways', async () => {
  const app = await spyApp({ brackets: 'true' });
  try {
    await (await fetch(`${app.base}/gen?brackets=false`)).text();
    assert.equal(app.asked.pop().brackets, false);
    await (await fetch(`${app.base}/gen`)).text();
    assert.equal(app.asked.pop().brackets, true);
  } finally {
    app.server.close();
  }
});

test('negatives=false keeps every number and every step at 0 or above', async () => {
  // Left alone, samathgen puts a negative number in about one task in three
  // of 3 numbers, as in -29+47, and a few more pass below zero on the way, as
  // in 2-5+15.
  for (const query of ['length=2', 'length=4&brackets=true', 'length=12', 'length=12&brackets=true']) {
    const res = await fetch(`${base}/gen?negatives=false&count=${COUNT_MAX}&${query}`);
    assert.equal(res.status, 200, query);
    for (const { task, answer } of await res.json()) {
      assert.equal(evaluate(task.join(''), { negatives: false }), answer, task.join(''));
    }
  }
});

test('negatives in the request overrides the config both ways', async () => {
  const app = await spyApp({ negatives: 'false' });
  try {
    await (await fetch(`${app.base}/gen`)).text();
    assert.equal(app.asked.pop().negatives, false);
    await (await fetch(`${app.base}/gen?negatives=true`)).text();
    assert.equal(app.asked.pop().negatives, true);
  } finally {
    app.server.close();
  }

  const drawn = [[2, '-', 5, '+', 15], [-3, '+', 15], [17, '-', 5]];
  let call = 0;
  const strict = await listen(createApp(readConfig({ negatives: 'false' }), () => {
    const task = drawn[call++ % drawn.length];
    return { task, answer: 12, quizOptions: [] };
  }));
  try {
    assert.match(await (await fetch(`${strict.base}/gen?c=true`)).text(), /^17-5 /);
    assert.equal(call, 3);
    call = 0;
    assert.match(await (await fetch(`${strict.base}/gen?c=true&negatives=true`)).text(), /^2-5\+15 /);
  } finally {
    strict.server.close();
  }
});

test('max in the environment is the default for every request, and a request can name its own', async () => {
  const app = await listen(createApp(readConfig({ max: '20' })));
  try {
    const small = await (await fetch(`${app.base}/gen?count=50&seed=7`)).json();
    for (const { task, answer, quizOptions } of small) {
      const numbers = [...task.filter((piece) => typeof piece === 'number'), answer, ...quizOptions];
      for (const number of numbers) assert.ok(Math.abs(number) <= 20, `${task.join('')} gives ${number}`);
    }
    const wide = await (await fetch(`${app.base}/gen?count=50&seed=7&max=10000`)).json();
    assert.ok(wide.some(({ task }) => task.some((piece) => typeof piece === 'number' && piece > 20)));
  } finally {
    app.server.close();
  }
});

test('operators in the environment are the default for every request, and a request can name its own', async () => {
  const app = await listen(createApp(readConfig({ operators: 'add,subtract' })));
  try {
    const plain = await (await fetch(`${app.base}/gen?count=50&seed=3`)).json();
    for (const { task } of plain) assert.ok(!task.some((piece) => piece === '*' || piece === '/'), task.join(''));
    const times = await (await fetch(`${app.base}/gen?count=50&seed=3&operators=multiply`)).json();
    for (const { task } of times) assert.ok(!task.some((piece) => piece === '+' || piece === '-'), task.join(''));
  } finally {
    app.server.close();
  }
});

test('operators from the environment are read only when they are known names, each once', () => {
  assert.deepEqual(readConfig({ operators: 'divide,add' }).operators, ['add', 'divide']);
  assert.deepEqual(readConfig({ operators: 'multiply' }).operators, ['multiply']);
  for (const operators of ['', 'add,modulo', 'add,add', '+,-', 'Add']) {
    assert.equal(readConfig({ operators }).operators, undefined, operators);
  }
});

test('an answerMax over the default max says so when the request did not send a max', async () => {
  const app = await listen(createApp(readConfig({ max: '20' })));
  try {
    assert.equal(await badRequest({ base: app.base }, 'answerMin=50&answerMax=80'), "answerMax must not be more than max, 80 is more than 20, the server's default max");
    assert.equal(await badRequest({ base: app.base }, 'answerMin=50&answerMax=80&max=70'), 'answerMax must not be more than max, 80 is more than 70');
  } finally {
    app.server.close();
  }
});

test('max from the environment is read only when it is a number from 10 to 10000', () => {
  assert.equal(readConfig({ max: '20' }).max, 20);
  assert.equal(readConfig({ max: '10' }).max, 10);
  assert.equal(readConfig({ max: '10000' }).max, 10000);
  for (const max of ['', '0', '9', '10001', '20.5', '20 apples', '-20', 'twenty']) {
    assert.equal(readConfig({ max }).max, undefined, max);
  }
});

test('a query answer range up to 100 wide is served, and a wider one is a 400 that says so', async () => {
  const app = await listen(createApp(readConfig({})));
  try {
    assert.equal((await fetch(`${app.base}/gen?answerMin=0&answerMax=100&count=5&seed=3`)).status, 200);
    assert.equal(await badRequest({ base: app.base }, 'answerMin=0&answerMax=101'), 'answerMax must be at most 100 more than answerMin, 101 is 101 more than 0');
  } finally {
    app.server.close();
  }
});

test('answerMin and answerMax in the environment are the range for every request that does not name one', async () => {
  const app = await listen(createApp(readConfig({ answerMin: '50', answerMax: '100' })));
  try {
    const quiz = await (await fetch(`${app.base}/gen?count=40&seed=3`)).json();
    for (const { answer, quizOptions } of quiz) {
      for (const number of [answer, ...quizOptions]) assert.ok(number >= 50 && number <= 100, `${answer} with ${quizOptions}`);
    }
    const own = await (await fetch(`${app.base}/gen?count=40&seed=3&answerMin=10&answerMax=12`)).json();
    for (const { answer } of own) assert.ok(answer >= 10 && answer <= 12, String(answer));
  } finally {
    app.server.close();
  }
});

test('an answer range from the environment of one number gives that number as every answer', async () => {
  assert.deepEqual(readConfig({ answerMin: '50', answerMax: '50' }).answers, { min: 50, max: 50 });
  const app = await listen(createApp(readConfig({ answerMin: '50', answerMax: '50' })));
  try {
    const quiz = await (await fetch(`${app.base}/gen?count=5&seed=3`)).json();
    assert.equal(quiz.length, 5);
    for (const { answer } of quiz) assert.equal(answer, 50);
  } finally {
    app.server.close();
  }
});

test('an answer range in the environment that the max of a request rules out is a 400 that says so', async () => {
  const app = await listen(createApp(readConfig({ answerMin: '50', answerMax: '100' })));
  try {
    assert.equal(await badRequest({ base: app.base }, 'max=70'), "answerMax must not be more than max, 100 is more than 70, the server's default answerMax");
    assert.equal((await fetch(`${app.base}/gen?max=100&c=true`)).status, 200);
  } finally {
    app.server.close();
  }
});

test('an answer range in the environment that the other settings cannot build is left out', async () => {
  const app = await listen(createApp(readConfig({ answerMin: '0', answerMax: '0', operators: 'multiply' })));
  try {
    for (const { answer } of await (await fetch(`${app.base}/gen?count=20&seed=3`)).json()) {
      assert.ok(answer >= 10 && answer <= 20, String(answer));
    }
    const own = await fetch(`${app.base}/gen?answerMin=0&answerMax=0`);
    assert.equal(own.status, 400);
  } finally {
    app.server.close();
  }
});

test('every length in the configured range can be built with the default settings', () => {
  assert.equal(unbuildableLength(readConfig({})), undefined);
  assert.equal(unbuildableLength(readConfig({ operators: 'divide', brackets: 'never', lengthFrom: '2', lengthTo: '6' })), undefined);
});

test('the first configured length the settings cannot build is named', () => {
  assert.match(unbuildableLength(readConfig({ operators: 'divide', brackets: 'never', lengthFrom: '10', lengthTo: '12' })), /^no task of 10 terms /);
});

test('an answer range from the environment that cannot be built is left out, so it is not named', async () => {
  const env = { answerMin: '0', answerMax: '0', operators: 'multiply' };
  assert.equal(unbuildableLength(readConfig(env)), undefined);
  const app = await listen(createApp(readConfig(env)));
  try {
    const tasks = await (await fetch(`${app.base}/gen?count=20&seed=3`)).json();
    for (const { answer } of tasks) assert.ok(answer >= 10 && answer <= 20, String(answer));
  } finally {
    app.server.close();
  }
});

test('an answer range from the environment needs both of its ends', () => {
  assert.equal(readConfig({ answerMin: '50' }).answers, undefined);
  assert.equal(readConfig({ answerMax: '50' }).answers, undefined);
});

test('the spec gives the range from the environment as the default', async () => {
  const app = await listen(createApp(readConfig({ answerMin: '50', answerMax: '100' })));
  try {
    const spec = await (await fetch(`${app.base}/openapi.json`)).json();
    const parameters = Object.fromEntries(spec.paths['/gen'].get.parameters.map((p) => [p.name, p]));
    assert.match(parameters.answerMin.description, /from 50 to 100, as the server is set up/);
    assert.match(parameters.max.description, /Without answerMin and answerMax the answers are from 50 to 100/);
  } finally {
    app.server.close();
  }
});

test('an answer range from the environment is read only when it is whole, ordered, at most 100 wide and within max', () => {
  assert.deepEqual(readConfig({ answerMin: '50', answerMax: '100' }).answers, { min: 50, max: 100 });
  assert.deepEqual(readConfig({ answerMin: '0', answerMax: '100', max: '100' }).answers, { min: 0, max: 100 });
  for (const env of [
    { answerMin: '50' },
    { answerMax: '100' },
    { answerMin: '100', answerMax: '50' },
    { answerMin: '0', answerMax: '101' },
    { answerMin: '-1', answerMax: '5' },
    { answerMin: '50', answerMax: '10001' },
    { answerMin: '20.5', answerMax: '40' },
    { answerMin: '50', answerMax: '100', max: '70' },
  ]) {
    assert.equal(readConfig(env).answers, undefined, JSON.stringify(env));
  }
});

const badRequest = async (app, query) => {
  const res = await fetch(`${app.base}/gen?${query}`);
  assert.equal(res.status, 400, query);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  const { error, ...rest } = await res.json();
  assert.deepEqual(rest, {}, 'nothing but "error" in the body');
  return error;
};

test('a length, brackets or negatives it cannot honour is a 400 that says why', async () => {
  const app = await spyApp();
  try {
    for (const [query, error] of [
      ['length=1', 'length must be a whole number from 2 to 12, not "1"'],
      ['length=13', 'length must be a whole number from 2 to 12, not "13"'],
      ['length=4.5', 'length must be a whole number from 2 to 12, not "4.5"'],
      ['length=abc', 'length must be a whole number from 2 to 12, not "abc"'],
      ['length=', 'length must be a whole number from 2 to 12, not ""'],
      ['length=-3', 'length must be a whole number from 2 to 12, not "-3"'],
      ['length=3&length=4', 'length was sent 2 times, send it once'],
      ['brackets=yes', 'brackets must be true, false or never, not "yes"'],
      ['brackets=1', 'brackets must be true, false or never, not "1"'],
      ['brackets=TRUE', 'brackets must be true, false or never, not "TRUE"'],
      ['brackets=Never', 'brackets must be true, false or never, not "Never"'],
      ['negatives=no', 'negatives must be true or false, not "no"'],
      ['negatives=', 'negatives must be true or false, not ""'],
      ['negatives=false&negatives=false', 'negatives was sent 2 times, send it once'],
    ]) {
      assert.equal(await badRequest(app, query), error, query);
    }
    const res = await fetch(`${app.base}/gen?c=true&length=40`);
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /^text\/plain/);
    assert.equal(await res.text(), 'length must be a whole number from 2 to 12, not "40"');
    assert.equal(app.asked.length, 0, 'the generator was called for a bad request');
  } finally {
    app.server.close();
  }
});

test('every parameter that is wrong is named in one answer', async () => {
  const app = await spyApp();
  try {
    assert.equal(
      await badRequest(app, 'length=99&brackets=maybe&count=0&seed=-1&negatives=false'),
      'length must be a whole number from 2 to 12, not "99"; brackets must be true, false or never, not "maybe"; '
        + `count must be a whole number from 1 to ${COUNT_MAX}, not "0"; seed must be a whole number from 0 to ${SEED_MAX}, not "-1"`,
    );
    assert.equal(app.asked.length, 0);
  } finally {
    app.server.close();
  }
});

test('a long or odd value is shortened and quoted, not echoed raw', async () => {
  const app = await spyApp();
  try {
    assert.equal(
      await badRequest(app, `length=${'9'.repeat(500)}`),
      `length must be a whole number from 2 to 12, not "${'9'.repeat(24)}..."`,
    );
    assert.equal(
      await badRequest(app, 'length=a%0Ab%22c'),
      'length must be a whole number from 2 to 12, not "a\\nb\\"c"',
    );
    const res = await fetch(`${app.base}/gen?c=true&length=a%0Ab`);
    assert.equal((await res.text()).includes('\n'), false, 'one line, as SaMathCLI reads it');
  } finally {
    app.server.close();
  }
});

test('a value cut short is cut between characters, not inside an emoji', async () => {
  const app = await spyApp();
  try {
    assert.equal(
      await badRequest(app, `length=${encodeURIComponent(`${'a'.repeat(23)}${'😀'.repeat(2)}`)}`),
      `length must be a whole number from 2 to 12, not "${'a'.repeat(23)}😀..."`,
    );
  } finally {
    app.server.close();
  }
});

test('count asks for a whole quiz in one request', async () => {
  for (const count of [1, 2, 20, COUNT_MAX]) {
    const res = await fetch(`${base}/gen?count=${count}`);
    assert.equal(res.status, 200, `count=${count}`);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    const tasks = await res.json();
    assert.equal(tasks.length, count);
    for (const { task, answer, quizOptions } of tasks) {
      assert.equal(evaluate(task.join('')), answer);
      assert.equal(quizOptions.length, 4);
      assert.ok(quizOptions.includes(answer));
    }
  }
  assert.ok(!Array.isArray(await (await fetch(`${base}/gen`)).json()), 'without count it is one task');
});

test('count with c=true is one CLI line per task', async () => {
  const res = await fetch(`${base}/gen?c=true&count=25`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/plain/);
  const body = await res.text();
  assert.ok(body.endsWith('\n'), 'every line, the last one too, ends in a newline');
  const lines = body.slice(0, -1).split('\n');
  assert.equal(lines.length, 25);
  for (const line of lines) assert.match(line, CLI_LINE);
});

test('a count of one is a list of one in either format', async () => {
  const list = await (await fetch(`${base}/gen?count=1`)).json();
  assert.ok(Array.isArray(list));
  assert.equal(list.length, 1);
  const text = await (await fetch(`${base}/gen?c=true&count=1`)).text();
  assert.ok(text.endsWith('\n'));
  const lines = text.slice(0, -1).split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], CLI_LINE);
});

test('each task of a count draws its own length unless the request fixes one', async () => {
  const app = await spyApp({ lengthFrom: '2', lengthTo: '5' });
  try {
    await (await fetch(`${app.base}/gen?count=60`)).text();
    assert.equal(app.asked.length, 60);
    assert.deepEqual([...new Set(app.asked.map((a) => a.length))].sort(), [2, 3, 4, 5]);
    app.asked.length = 0;
    await (await fetch(`${app.base}/gen?count=10&length=6&brackets=true`)).text();
    assert.deepEqual(app.asked, Array(10).fill({ length: 6, brackets: true, negatives: true }));
  } finally {
    app.server.close();
  }
});

test('a quiz does not ask the same question twice', async () => {
  // There are about 1 200 2-term tasks and "5*2" alone is one in 104 of
  // them, so a third of 20-question quizzes of them would ask one twice.
  for (const query of ['length=2&count=20', 'length=2&count=100', 'count=100']) {
    for (let i = 0; i < 10; i++) {
      const tasks = (await (await fetch(`${base}/gen?${query}`)).json()).map(({ task }) => task.join(''));
      assert.equal(new Set(tasks).size, tasks.length, `${query}: ${tasks}`);
    }
  }

  const drawn = [[2, '+', 3], [2, '+', 3], [4, '*', 4], [2, '+', 3], [4, '*', 4], [20, '-', 1]];
  let call = 0;
  const app = await listen(createApp(readConfig({}), () => {
    const task = drawn[call++ % drawn.length];
    return { task, answer: evaluate(task.join('')), quizOptions: [] };
  }));
  try {
    const lines = (await (await fetch(`${app.base}/gen?c=true&count=3`)).text()).trim().split('\n');
    assert.deepEqual(lines.map((line) => line.split(' ')[0]), ['2+3', '4*4', '20-1']);
  } finally {
    app.server.close();
  }
});

test('a quiz with fewer tasks to give than it asks for repeats rather than fails', async () => {
  const app = await listen(createApp(readConfig({}), () => ({ task: [2, '+', 3], answer: 5, quizOptions: [] })));
  try {
    const res = await fetch(`${app.base}/gen?count=3`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).map(({ task }) => task.join('')), ['2+3', '2+3', '2+3']);
  } finally {
    app.server.close();
  }
});

test('a count it cannot honour is a 400 that says why', async () => {
  const app = await spyApp();
  try {
    for (const query of ['count=0', `count=${COUNT_MAX + 1}`, 'count=-2', 'count=2.5', 'count=many', 'count=', 'count=3&count=4']) {
      const res = await fetch(`${app.base}/gen?${query}`);
      assert.equal(res.status, 400, query);
      assert.match((await res.json()).error, new RegExp(`^count (must be a whole number from 1 to ${COUNT_MAX}, not|was sent 2 times)`), query);
    }
    assert.equal(app.asked.length, 0, 'the generator was called for a bad request');
  } finally {
    app.server.close();
  }
});

test('the same seed is the same quiz, in either format', async () => {
  for (const query of ['seed=42', 'seed=42&length=5&brackets=true', 'seed=7&count=10', 'seed=0&c=true&count=10']) {
    const first = await (await fetch(`${base}/gen?${query}`)).text();
    for (let i = 0; i < 5; i++) {
      assert.equal(await (await fetch(`${base}/gen?${query}`)).text(), first, query);
    }
  }
});

test('different seeds are different quizzes', async () => {
  const seen = new Set();
  for (let seed = 0; seed < 30; seed++) {
    seen.add(await (await fetch(`${base}/gen?c=true&length=6&seed=${seed}`)).text());
  }
  assert.ok(seen.size > 25, `${seen.size} different tasks out of 30 seeds`);
});

test('task i of a count is the task for seed + i, and the seed wraps at 32 bits', async () => {
  const batch = await (await fetch(`${base}/gen?seed=100&count=6`)).json();
  for (let i = 0; i < 6; i++) {
    const single = await (await fetch(`${base}/gen?seed=${100 + i}`)).json();
    assert.deepEqual(batch[i], single, `task ${i}`);
  }
  const wrapped = await (await fetch(`${base}/gen?seed=${SEED_MAX}&count=2`)).json();
  assert.deepEqual(wrapped[1], await (await fetch(`${base}/gen?seed=0`)).json());
});

test('a seeded task is still checked', async (t) => {
  for (let seed = 0; seed < 120; seed++) {
    const { task, answer, quizOptions } = await (await fetch(`${base}/gen?seed=${seed}&length=${2 + (seed % 5)}`)).json();
    assert.equal(evaluate(task.join('')), answer, `seed ${seed}`);
    assert.ok(quizOptions.includes(answer));
  }

  t.mock.method(console, 'error', () => {});
  const failing = await listen(createApp(readConfig({}), () => {
    throw new Error('boom');
  }));
  try {
    assert.equal((await fetch(`${failing.base}/gen?seed=1`)).status, 500);
  } finally {
    failing.server.close();
  }

  // A seed names one task, so a wrong one is not asked for again: it would
  // only come back the same.
  let calls = 0;
  const wrong = await listen(createApp(readConfig({}), () => {
    calls++;
    return { task: [2, '+', 2], answer: 5, quizOptions: [] };
  }));
  try {
    assert.equal((await fetch(`${wrong.base}/gen?seed=1`)).status, 500);
    assert.equal(calls, 1);
  } finally {
    wrong.server.close();
  }
});

test('the generator is handed the seed of each task, and none for an unseeded one', async () => {
  const seen = [];
  const app = await listen(createApp(readConfig({}), (length, options) => {
    seen.push({ length, seed: options.seed });
    return { task: [seen.length, '+', 1], answer: seen.length + 1, quizOptions: [] };
  }));
  try {
    await (await fetch(`${app.base}/gen?seed=10&count=3&length=4`)).text();
    assert.deepEqual(seen.splice(0), [10, 11, 12].map((seed) => ({ length: 4, seed })));
    await (await fetch(`${app.base}/gen?seed=${SEED_MAX}&count=2&length=4`)).text();
    assert.deepEqual(seen.splice(0).map(({ seed }) => seed), [SEED_MAX, 0], 'the seed wraps at 32 bits');
    await (await fetch(`${app.base}/gen?length=4`)).text();
    assert.deepEqual(seen.splice(0), [{ length: 4, seed: undefined }]);
    // The length of a task without one is a function of its seed.
    await (await fetch(`${app.base}/gen?seed=77&count=40`)).text();
    const first = seen.splice(0);
    const other = await listen(createApp(readConfig({}), (length, options) => {
      seen.push({ length, seed: options.seed });
      return { task: [seen.length + 100, '+', 1], answer: seen.length + 101, quizOptions: [] };
    }));
    try {
      await (await fetch(`${other.base}/gen?seed=77&count=40`)).text();
    } finally {
      other.server.close();
    }
    assert.deepEqual(seen.splice(0), first);
    assert.ok(new Set(first.map(({ length }) => length)).size > 1, 'the lengths differ from task to task');
  } finally {
    app.server.close();
  }
});

test('a seed names the same tasks whatever Math.random says', async (t) => {
  const queries = [
    'seed=42', 'seed=42&length=5&brackets=true', 'seed=7&count=10&answerMin=50&answerMax=100',
    'seed=9&count=5&operators=add,subtract&max=20&c=true', 'seed=3&count=20',
  ];
  const ordinary = await listen(createApp(readConfig({})));
  const bodies = [];
  try {
    for (const query of queries) bodies.push(await (await fetch(`${ordinary.base}/gen?${query}`)).text());
  } finally {
    ordinary.server.close();
  }
  // A fresh server, with nothing kept from the first, asked while every call
  // to Math.random gives the same number.
  const fresh = await listen(createApp(readConfig({})));
  const random = t.mock.method(Math, 'random', () => 0.123);
  try {
    for (const [i, query] of queries.entries()) {
      assert.equal(await (await fetch(`${fresh.base}/gen?${query}`)).text(), bodies[i], query);
    }
  } finally {
    random.mock.restore();
    fresh.server.close();
  }
});

test('a seed it cannot honour is a 400 that says why', async () => {
  const app = await spyApp();
  try {
    for (const query of ['seed=-1', `seed=${SEED_MAX + 1}`, 'seed=1.5', 'seed=abc', 'seed=', 'seed=1&seed=2']) {
      const res = await fetch(`${app.base}/gen?${query}`);
      assert.equal(res.status, 400, query);
      assert.match((await res.json()).error, new RegExp(`^seed (must be a whole number from 0 to ${SEED_MAX}, not|was sent 2 times)`), query);
    }
    assert.equal((await fetch(`${app.base}/gen?seed=${SEED_MAX}`)).status, 200);
    assert.equal(app.asked.length, 1, 'only the valid request reached the generator');
  } finally {
    app.server.close();
  }
});

test('readConfig falls back on anything that is not a whole number', () => {
  assert.deepEqual(readConfig({}), { lengthFrom: 2, lengthTo: 4, brackets: false, negatives: true, max: undefined, answers: undefined, operators: undefined, accessLog: false, port: 3000 });
  assert.deepEqual(
    readConfig({ lengthFrom: 'abc', lengthTo: '', brackets: 'yes', negatives: 'no', PORT: 'x' }),
    { lengthFrom: 2, lengthTo: 4, brackets: false, negatives: true, max: undefined, answers: undefined, operators: undefined, accessLog: false, port: 3000 },
  );
});

test('readConfig does not read a whole number out of a setting that has more in it', () => {
  assert.deepEqual(
    readConfig({ lengthFrom: '3.5', lengthTo: '4 apples', PORT: '8080x' }),
    { lengthFrom: 2, lengthTo: 4, brackets: false, negatives: true, max: undefined, answers: undefined, operators: undefined, accessLog: false, port: 3000 },
  );
  assert.equal(readConfig({ lengthTo: '-3' }).lengthTo, 2);
});

test('every setting that is not taken as given has a note with what is used, and one that is has none', () => {
  const taken = {
    PORT: '8080', lengthFrom: '12', lengthTo: '2', brackets: 'never', negatives: 'false', accessLog: 'true',
    max: '20', answerMin: '0', answerMax: '20',
  };
  assert.deepEqual(settingNotes({}), []);
  assert.deepEqual(settingNotes({ ...taken, operators: 'add,subtract', lengthFrom: '2', lengthTo: '3' }), []);
  assert.deepEqual(settingNotes(Object.fromEntries(Object.keys(taken).map((name) => [name, '']))), []);
  for (const [env, note] of [
    [{ PORT: '70000' }, 'PORT must be a whole number from 1 to 65535, not "70000", so the port is 3000'],
    [{ lengthFrom: '3.5' }, 'lengthFrom must be a whole number from 2 to 12, not "3.5", so it is 2'],
    [{ lengthTo: '20' }, 'lengthTo must be a whole number from 2 to 12, not "20", so it is 12'],
    [{ brackets: 'TRUE' }, 'brackets must be true, false or never, not "TRUE", so it is false'],
    [{ accessLog: '1' }, 'accessLog must be true or false, not "1", so it is false'],
    [{ answerMax: '100' }, 'answerMax needs answerMin as well, so it is ignored'],
    [{ answerMin: '0', answerMax: '200' }, 'answerMax must be at most 100 more than answerMin, 200 is 200 more than 0, so answerMin and answerMax are ignored'],
    [{ answerMin: '0', answerMax: '30', max: '20' }, 'answerMax must not be more than max, 30 is more than 20, the server\'s default max, so answerMin and answerMax are ignored'],
  ]) assert.deepEqual(settingNotes(env), [note]);
  const [unbuilt] = settingNotes({ operators: 'multiply', answerMin: '0', answerMax: '0' });
  assert.match(unbuilt, /^no task of 2 terms evaluating to 0 can be built from .*, so answerMin and answerMax are ignored$/);
});

test('readConfig falls back on a PORT that is not a port', () => {
  for (const PORT of ['0', '-1', '65536', '70000']) {
    assert.equal(readConfig({ PORT }).port, 3000, PORT);
  }
  assert.equal(readConfig({ PORT: '1' }).port, 1);
  assert.equal(readConfig({ PORT: '65535' }).port, 65535);
});

test('readConfig clamps lengths to 2..12 and reads brackets and negatives as flags', () => {
  assert.deepEqual(
    readConfig({ lengthFrom: '0', lengthTo: '400', brackets: 'true', negatives: 'false', PORT: '8080' }),
    { lengthFrom: 2, lengthTo: 12, brackets: true, negatives: false, max: undefined, answers: undefined, operators: undefined, accessLog: false, port: 8080 },
  );
  assert.equal(readConfig({ brackets: 'false' }).brackets, false);
  assert.equal(readConfig({ negatives: 'true' }).negatives, true);
  assert.equal(readConfig({ accessLog: 'true' }).accessLog, true);
  assert.equal(readConfig({ accessLog: 'yes' }).accessLog, false);
});

test('brackets=never in the environment is the default for every request', async () => {
  assert.equal(readConfig({ brackets: 'never' }).brackets, 'never');
  assert.equal(readConfig({ brackets: 'Never' }).brackets, false);
  const app = await spyApp({ brackets: 'never' });
  try {
    await (await fetch(`${app.base}/gen`)).text();
    assert.equal(app.asked.pop().brackets, 'never');
    await (await fetch(`${app.base}/gen?brackets=false`)).text();
    assert.equal(app.asked.pop().brackets, false);
    const spec = await (await fetch(`${app.base}/openapi.json`)).json();
    const parameter = spec.paths['/gen'].get.parameters.find((p) => p.name === 'brackets');
    assert.equal(parameter.schema.default, 'never');
  } finally {
    app.server.close();
  }
});

test('a path that is not served is a 404 in JSON', async () => {
  for (const path of ['/nope', '/gen/extra', '/__proto__', '/constructor', '/healthz.json']) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(await res.json(), { error: 'not found' }, path);
  }
});

test('a trailing slash or capitals still reach the endpoint', async () => {
  for (const path of ['/gen/', '/GEN', '/healthz/', '/Healthz']) {
    assert.equal((await fetch(`${base}${path}`)).status, 200, path);
  }
});

test('a letter written as a percent escape in the path is the letter', async () => {
  for (const path of ['/%67en', '/%47EN/', '/health%7a']) {
    assert.equal((await fetch(`${base}${path}`)).status, 200, path);
  }
  for (const path of ['/gen%2F', '/gen%2f%2f', '/%2567en', '/gen%00']) {
    assert.equal((await fetch(`${base}${path}`)).status, 404, path);
  }
});

test('a CONNECT gets the 405 the other methods get, and its connection is closed after it', async () => {
  const { port } = server.address();
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.end('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n');
  let reply = '';
  for await (const chunk of socket) reply += chunk;
  assert.match(reply, /^HTTP\/1\.1 405 Method Not Allowed\r\n/);
  assert.match(reply, /\r\nAllow: GET, HEAD, OPTIONS\r\n/);
  assert.match(reply, /\r\nAccess-Control-Allow-Origin: \*\r\n/);
  assert.ok(reply.endsWith('{"error":"method not allowed"}'), reply);
});

test('a CONNECT sent right behind other requests is answered after them, and the server stays up', async () => {
  const { port } = server.address();
  const host = 'HTTP/1.1\r\nHost: x\r\n';
  for (const [ahead, statuses] of [
    [`GET /healthz ${host}\r\n`, ['200', '405']],
    [`GET /healthz ${host}\r\nGET /nope ${host}\r\n`, ['200', '404', '405']],
    [`GET /healthz ${host}Expect: foo\r\n\r\n`, ['417', '405']],
    [`GET /healthz ${host}Connection: close\r\n\r\n`, ['200']],
  ]) {
    const reply = await exchange(port, `${ahead}CONNECT example.test:443 ${host}\r\n`);
    assert.deepEqual([...reply.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map(([, status]) => status), statuses, ahead);
  }
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('an Expect other than 100-continue gets a JSON 417 with the CORS header', async () => {
  const { port } = server.address();
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.end('GET /gen HTTP/1.1\r\nHost: x\r\nExpect: foo\r\nConnection: close\r\n\r\n');
  let reply = '';
  for await (const chunk of socket) reply += chunk;
  assert.match(reply, /^HTTP\/1\.1 417 Expectation Failed\r\n/);
  assert.match(reply, /\r\nAccess-Control-Allow-Origin: \*\r\n/);
  assert.ok(reply.endsWith('{"error":"expectation failed"}'), reply);
});

test('an HTTP/1.1 request without a Host header gets the JSON 400 with the CORS header', async () => {
  const { port } = server.address();
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.end('GET /gen HTTP/1.1\r\nConnection: close\r\n\r\n');
  let reply = '';
  for await (const chunk of socket) reply += chunk;
  assert.match(reply, /^HTTP\/1\.1 400 Bad Request\r\n/);
  assert.match(reply, /\r\nAccess-Control-Allow-Origin: \*\r\n/);
  assert.ok(reply.endsWith('{"error":"bad request"}'), reply);
});

test('a target sent as a full URL, as a proxy sends it, reaches the same endpoint', async () => {
  const { port } = server.address();
  for (const target of [`http://127.0.0.1:${port}/healthz`, `http://example.test/gen?c=true`, `HTTP://example.test/gen/`]) {
    const socket = net.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.end(`GET ${target} HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n`);
    let reply = '';
    for await (const chunk of socket) reply += chunk;
    assert.match(reply, /^HTTP\/1\.1 200 /, target);
  }
});

test('a method the endpoint does not take is a 405 that lists the ones it does', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    for (const path of ['/', '/healthz', '/gen']) {
      const res = await fetch(`${base}${path}`, { method });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal(res.headers.get('allow'), 'GET, HEAD, OPTIONS');
      assert.deepEqual(await res.json(), { error: 'method not allowed' });
    }
  }
});

test('HEAD answers with the headers of the GET and no body', async () => {
  for (const path of ['/', '/healthz', '/gen?seed=3']) {
    const res = await fetch(`${base}${path}`, { method: 'HEAD' });
    assert.equal(res.status, 200, path);
    assert.ok(Number(res.headers.get('content-length')) > 0, path);
    assert.equal(await res.text(), '', path);
  }
});

test('OPTIONS is a 204 that lists the methods', async () => {
  const res = await fetch(`${base}/gen`, { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('allow'), 'GET, HEAD, OPTIONS');
});

test('OPTIONS * is a 204 that lists the methods of the server', async () => {
  const { port } = server.address();
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.end('OPTIONS * HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n');
  let reply = '';
  for await (const chunk of socket) reply += chunk;
  assert.match(reply, /^HTTP\/1\.1 204 No Content\r\n/);
  assert.match(reply, /\r\nAllow: GET, HEAD, OPTIONS\r\n/);
});

test('a response says how long it is and does not name the framework', async () => {
  const res = await fetch(`${base}/gen?count=5`);
  const body = await res.text();
  assert.equal(Number(res.headers.get('content-length')), Buffer.byteLength(body));
  assert.equal(res.headers.get('x-powered-by'), null);
});

test('a name sent twice is refused rather than read as either value', async () => {
  for (const query of ['c=true&c=false', 'c=true&c=true']) {
    const res = await fetch(`${base}/gen?${query}`);
    assert.equal(res.status, 400, query);
    assert.match(res.headers.get('content-type'), /^application\/json/, query);
    assert.deepEqual(await res.json(), { error: 'c was sent 2 times, send it once' }, query);
  }
});

// A config that reads fine while the app is built and throws on the first
// request, to reach the handler's last resort.
const brokenConfig = () => {
  const config = readConfig({});
  let built = false;
  Object.defineProperty(config, 'negatives', {
    get() {
      if (built) throw new Error('boom');
      built = true;
      return true;
    },
  });
  return config;
};

test('a request that breaks the handler is a 500, not a dropped connection', async (t) => {
  t.mock.method(console, 'error', () => {});
  const broken = await listen(createApp(brokenConfig()));
  try {
    const res = await fetch(`${broken.base}/gen`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'internal error' });
  } finally {
    broken.server.close();
  }
});

test('a parameter that is a typo of a known one is a 400 that suggests the right one', async () => {
  const app = await spyApp();
  try {
    for (const [name, suggestion] of [
      ['lenght', 'length'], ['lengh', 'length'], ['bracket', 'brackets'], ['Brackets', 'brackets'],
      ['negative', 'negatives'], ['negatvies', 'negatives'], ['counts', 'count'], ['cuont', 'count'],
      ['sed', 'seed'], ['seeds', 'seed'], ['maxx', 'max'], ['mac', 'max'], ['operator', 'operators'], ['operaters', 'operators'],
    ]) {
      assert.equal(await badRequest(app, `${name}=3`), `unknown parameter "${name}", did you mean ${suggestion}?`, name);
    }
    assert.equal(
      await badRequest(app, 'lenght=3&bracket=true&count=0'),
      'unknown parameter "lenght", did you mean length?; unknown parameter "bracket", did you mean brackets?; '
        + `count must be a whole number from 1 to ${COUNT_MAX}, not "0"`,
    );
    assert.equal(app.asked.length, 0);
  } finally {
    app.server.close();
  }
});

test('a parameter that is no typo of a known one is ignored', async () => {
  const app = await spyApp();
  try {
    for (const query of ['utm_source=mail', '_=1700000000', 'ref=class4', 'lang=az', 'format=json', 'cb=12', 'x=1&y=2', `${'a'.repeat(15000)}=1`]) {
      assert.equal((await fetch(`${app.base}/gen?${query}`)).status, 200, query);
    }
  } finally {
    app.server.close();
  }
});

test('every answer, errors included, may be read from a page on another origin', async (t) => {
  t.mock.method(console, 'error', () => {});
  const broken = await listen(createApp(brokenConfig()));
  try {
    for (const [method, url] of [
      ['GET', `${base}/`], ['GET', `${base}/healthz`], ['GET', `${base}/gen`], ['GET', `${base}/gen?c=true&count=3`],
      ['HEAD', `${base}/gen`], ['GET', `${base}/gen?length=99`], ['GET', `${base}/nope`], ['POST', `${base}/gen`],
      ['GET', `${broken.base}/gen`],
    ]) {
      const res = await fetch(url, { method });
      assert.equal(res.headers.get('access-control-allow-origin'), '*', `${method} ${url} ${res.status}`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${method} ${url}`);
      assert.equal(res.headers.get('content-security-policy'), "default-src 'none'", `${method} ${url}`);
      await res.text();
    }
  } finally {
    broken.server.close();
  }
});

test('a preflight is answered with the methods and the headers asked about', async () => {
  const res = await fetch(`${base}/gen`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://class.example',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'x-class, accept',
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
  assert.equal(res.headers.get('access-control-allow-headers'), 'x-class, accept');
  assert.equal(res.headers.get('access-control-max-age'), '86400');
  assert.equal(res.headers.get('vary'), 'Access-Control-Request-Headers');
  const plain = await fetch(`${base}/gen`, { method: 'OPTIONS' });
  assert.equal(plain.headers.get('access-control-allow-headers'), 'Accept');
});

test('a page on another origin is allowed to read the ETag of an answer and the Allow of a refused method', async () => {
  const origin = { Origin: 'https://class.example' };
  for (const [path, init] of [['/gen?seed=5', {}], ['/openapi.json', {}], ['/gen', { method: 'POST' }]]) {
    const res = await fetch(`${base}${path}`, { ...init, headers: origin });
    await res.arrayBuffer();
    assert.equal(res.headers.get('access-control-expose-headers'), 'ETag, Allow', path);
  }
});

test('Accept: text/plain asks for the CLI line when c does not say', async () => {
  const text = (accept) => fetch(`${base}/gen?seed=9`, { headers: { Accept: accept } });
  for (const accept of ['text/plain', 'text/*', 'text/plain, application/json;q=0.5', 'application/json;q=0.1, text/plain', 'TEXT/PLAIN']) {
    const res = await text(accept);
    assert.match(res.headers.get('content-type'), /^text\/plain/, accept);
    assert.match(await res.text(), CLI_LINE, accept);
  }
  for (const accept of [
    'application/json', '*/*', 'text/plain;q=0.5, application/json', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'text/plain, application/json', 'text/plain;q=abc', 'image/png', '',
  ]) {
    const res = await text(accept);
    assert.match(res.headers.get('content-type'), /^application\/json/, accept);
    assert.ok((await res.json()).task, accept);
  }
  assert.match((await fetch(`${base}/gen?seed=9`)).headers.get('content-type'), /^application\/json/, 'no Accept at all');
});

test('a tie between text/plain and JSON is JSON, whichever is named first', async () => {
  for (const accept of ['text/plain, application/json', 'application/json, text/plain', 'text/plain;q=0.5, application/json;q=0.5']) {
    const res = await fetch(`${base}/gen?seed=9`, { headers: { Accept: accept } });
    assert.match(res.headers.get('content-type'), /^application\/json/, accept);
  }
});

test('a q above 1 is no weight, so text/plain with it is not the plain line', async () => {
  for (const accept of ['text/plain;q=2', 'text/plain;q=1.5, application/json']) {
    const res = await fetch(`${base}/gen?seed=9`, { headers: { Accept: accept } });
    assert.match(res.headers.get('content-type'), /^application\/json/, accept);
  }
});

test('c decides over Accept, and an error follows the same format', async () => {
  const withAccept = (query, accept) => fetch(`${base}/gen?${query}`, { headers: { Accept: accept } });
  assert.match((await withAccept('c=false', 'text/plain')).headers.get('content-type'), /^application\/json/);
  assert.match((await withAccept('c=true', 'application/json')).headers.get('content-type'), /^text\/plain/);
  const error = await withAccept('length=99', 'text/plain');
  assert.equal(error.status, 400);
  assert.equal(await error.text(), 'length must be a whole number from 2 to 12, not "99"');
  const list = await withAccept('count=4', 'text/plain');
  assert.equal((await list.text()).trim().split('\n').length, 4);
});

test('a query string of the longest request line is answered in a few milliseconds, not a hundred', async () => {
  // About 15.6 KB, the most Node reads in a request line; a name sent once
  // per pair used to cost a copy of every value before it.
  const path = `/gen?${'q=1&'.repeat(3900)}`;
  const times = [];
  for (let i = 0; i < 5; i++) {
    const began = performance.now();
    const res = await fetch(base + path);
    assert.equal(res.status, 200);
    await res.text();
    times.push(performance.now() - began);
  }
  times.sort((a, b) => a - b);
  assert.ok(times[2] < 50, `median ${times[2].toFixed(1)} ms`);
});

test('the answer to /gen says it varies with Accept and Accept-Encoding', async () => {
  for (const query of ['', '?c=true', '?length=99', '?seed=1']) {
    assert.equal((await fetch(`${base}/gen${query}`)).headers.get('vary'), 'Accept, Accept-Encoding', query);
  }
});

test('a query string past the header limit is refused, and the server goes on answering', async () => {
  const [head] = (await exchange(server.address().port, `GET /gen?x=${'a'.repeat(20_000)} HTTP/1.1\r\nHost: x\r\n\r\n`)).split('\r\n\r\n');
  assert.match(head, /^HTTP\/1\.1 431 /);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

// Sends `payload` as it is, and returns everything the server answers before it closes.
const exchange = async (port, payload) => {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.setEncoding('utf8');
  socket.end(payload);
  let answer = '';
  for await (const chunk of socket) answer += chunk;
  return answer;
};

test('a request the parser refuses is answered in JSON with the CORS header, as other errors are', async () => {
  const cases = [
    [`GET /gen?x=${'a'.repeat(20_000)} HTTP/1.1\r\nHost: x\r\n\r\n`, 431, 'request header fields too large'],
    ['NOT HTTP AT ALL\r\n\r\n', 400, 'bad request'],
  ];
  for (const [payload, status, error] of cases) {
    const [head, body] = (await exchange(server.address().port, payload)).split('\r\n\r\n');
    assert.match(head, new RegExp(`^HTTP/1\\.1 ${status} `));
    assert.match(head, /^Access-Control-Allow-Origin: \*$/m);
    assert.match(head, /^Content-Type: application\/json; charset=utf-8$/m);
    assert.deepEqual(JSON.parse(body), { error });
  }
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('a client that is still sending when it is refused reads why, and is not reset', async () => {
  const socket = net.connect(server.address().port, '127.0.0.1');
  await once(socket, 'connect');
  socket.setEncoding('utf8');
  socket.write(`GET /gen HTTP/1.1\r\nHost: x\r\nX-Long: ${'a'.repeat(20_000)}`);
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    socket.write('a'.repeat(20_000));
  }
  socket.end('\r\n\r\n');
  let answer = '';
  for await (const chunk of socket) answer += chunk;
  assert.deepEqual(answer.match(/HTTP\/1\.1 \d{3}/g), ['HTTP/1.1 431']);
});

test('the requests ahead of one the parser refuses are all answered', async () => {
  const get = (path) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;
  const answer = await exchange(server.address().port, `${get('/healthz')}${get('/nope')}${get('/healthz')}NOT HTTP AT ALL\r\n\r\n`);
  assert.deepEqual(answer.match(/HTTP\/1\.1 \d{3}/g), ['HTTP/1.1 200', 'HTTP/1.1 404', 'HTTP/1.1 200']);
});

test('a request that stalls past the headers timeout is answered 408 in JSON, then closed', { timeout: 15000 }, async () => {
  const app = createApp(readConfig({}), undefined, { headers: 300, request: 5000, keepAlive: 1000, check: 50 });
  const { server: slow } = await listen(app);
  const socket = net.connect(slow.address().port, '127.0.0.1');
  await once(socket, 'connect');
  socket.setEncoding('utf8');
  socket.write('GET /gen?seed=1 HTT');
  let answer = '';
  for await (const chunk of socket) answer += chunk;
  slow.close();
  const [head, body] = answer.split('\r\n\r\n');
  assert.match(head, /^HTTP\/1\.1 408 /);
  assert.deepEqual(JSON.parse(body), { error: 'request timeout' });
});

test('a request whose body stalls on a kept-alive connection is closed without a second answer', { timeout: 15000 }, async () => {
  const app = createApp(readConfig({}), undefined, { headers: 300, request: 300, keepAlive: 1000, check: 50 });
  const { server: slow } = await listen(app);
  const socket = net.connect(slow.address().port, '127.0.0.1');
  await once(socket, 'connect');
  socket.setEncoding('utf8');
  socket.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\nPOST /gen HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n');
  let answer = '';
  socket.on('data', (chunk) => { answer += chunk; });
  await once(socket, 'close');
  slow.close();
  assert.deepEqual(answer.match(/HTTP\/1\.1 \d{3}/g), ['HTTP/1.1 200', 'HTTP/1.1 405']);
});

test('a refused connection is cut when the client never closes its side', { timeout: 15000 }, async () => {
  const app = createApp(readConfig({}), undefined, { headers: 300, request: 5000, keepAlive: 500, check: 50 });
  const { server: slow } = await listen(app);
  for (const [payload, status] of [
    ['CONNECT example.test:443 HTTP/1.1\r\nHost: x\r\n\r\n', 405],
    ['GET /gen?seed=1 HTT', 408],
  ]) {
    const accepted = once(slow, 'connection');
    const socket = net.connect({ port: slow.address().port, host: '127.0.0.1', allowHalfOpen: true });
    socket.on('error', () => {});
    const [held] = await accepted;
    const closed = once(held, 'close');
    let answer = '';
    socket.on('data', (chunk) => { answer += chunk; });
    socket.write(payload);
    await once(socket, 'end');
    const ended = performance.now();
    await closed;
    assert.match(answer, new RegExp(`^HTTP/1\\.1 ${status} `));
    assert.ok(performance.now() - ended < 2000, `${status} held for ${performance.now() - ended} ms`);
    socket.destroy();
  }
  slow.close();
});

test('a client that stalls mid-request-line is dropped at the headers timeout, and others are still served', { timeout: 15000 }, async () => {
  const app = createApp(readConfig({}), undefined, { headers: 300, request: 5000, keepAlive: 1000, check: 50 });
  const { server: slow, base: slowBase } = await listen(app);
  const started = Date.now();
  const socket = net.connect(slow.address().port, '127.0.0.1');
  await once(socket, 'connect');
  socket.resume();
  socket.write('GET /gen?seed=1 HTT');
  const closed = once(socket, 'close');
  assert.equal((await fetch(`${slowBase}/healthz`)).status, 200);
  await closed;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 250 && elapsed < 4000, `dropped after ${elapsed} ms`);
  slow.close();
});

test('working=true lists the working of each task in the JSON answer, down to the answer', async () => {
  const task = await (await fetch(`${base}/gen?working=true&negatives=false&brackets=true&length=4&seed=2041`)).json();
  assert.deepEqual(task.working, ['23-(30-21)-3', '23-9-3', '14-3', '11']);
  assert.equal(task.working.at(-1), String(task.answer));

  const list = await (await fetch(`${base}/gen?working=true&count=20&length=5`)).json();
  assert.equal(list.length, 20);
  for (const { task: pieces, answer, working } of list) {
    assert.equal(working[0], pieces.join(''));
    assert.equal(working.at(-1), String(answer));
    for (const step of working) assert.equal(evaluate(step), answer, step);
  }
});

test('the answer without working is the same as before the parameter, and working=false is that answer', async () => {
  const plain = await fetch(`${base}/gen?seed=2041&count=3`);
  const off = await fetch(`${base}/gen?seed=2041&count=3&working=false`);
  assert.equal(await off.text(), await plain.text());
  assert.equal(off.headers.get('etag'), plain.headers.get('etag'));
  const on = await fetch(`${base}/gen?seed=2041&count=3&working=true`);
  assert.notEqual(on.headers.get('etag'), plain.headers.get('etag'));
});

test('working is refused with the plain-text line, and a value other than true or false is named', async () => {
  const plainLine = await fetch(`${base}/gen?c=true&working=true`);
  assert.equal(plainLine.status, 400);
  assert.equal(await plainLine.text(), 'working is only for the JSON answer, not the plain line');
  const accepted = await fetch(`${base}/gen?working=true`, { headers: { accept: 'text/plain' } });
  assert.equal(accepted.status, 400);
  const maybe = await fetch(`${base}/gen?working=maybe`);
  assert.equal(maybe.status, 400);
  assert.deepEqual(await maybe.json(), { error: 'working must be true or false, not "maybe"' });
});
