// The OpenAPI description of the server, built from the limits and settings
// the server itself runs on, so it cannot say 2 to 12 where the code says
// something else.
export const buildSpec = ({ version, lengthMin, lengthMax, countMax, seedMax, operatorNames, maxLeast, maxMost, answerLeast, answerLimit, answerSpan, defaultRange, redraws, cacheControl, config }) => {
  const maxDefault = config.max ?? maxMost;
  const answersDefault = config.answers
    ? `the answers are from ${config.answers.min} to ${config.answers.max}, as the server is set up`
    : `the answers are from ${defaultRange.min} to ${defaultRange.max}, or from half of a max below ${defaultRange.max} up to the max`;
  const operatorsDefault = config.operators ?? operatorNames;

  const error = (description) => ({
    description,
    content: {
      'application/json': { schema: { $ref: '#/components/schemas/Error' } },
      'text/plain': { schema: { type: 'string' } },
    },
  });

  const refused = {
    404: { description: 'The path is not one this server serves', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    405: {
      description: 'A method other than GET, HEAD and OPTIONS',
      headers: { Allow: { description: 'The methods the path takes', schema: { type: 'string' } } },
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
    },
  };

  return {
    openapi: '3.0.3',
    info: {
      title: 'SaMath API',
      description: 'Math tasks with a worked-out answer and four choices, for quizzes and worksheets.',
      version,
    },
    paths: {
      '/': {
        get: {
          summary: 'Greeting',
          responses: { 200: { description: 'Hello World', content: { 'text/plain': { schema: { type: 'string' } } } }, ...refused },
        },
      },
      '/healthz': {
        get: {
          summary: 'Whether the server is up',
          responses: {
            200: {
              description: 'The server answers',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ok'],
                    properties: { ok: { type: 'boolean', enum: [true] } },
                  },
                },
              },
            },
            ...refused,
          },
        },
      },
      '/openapi.json': {
        get: {
          summary: 'This description',
          responses: {
            200: {
              description: 'An OpenAPI 3 document',
              headers: {
                'Cache-Control': { description: `${cacheControl}.`, schema: { type: 'string' } },
                ETag: { description: 'A matching If-None-Match is answered with 304.', schema: { type: 'string' } },
              },
              content: { 'application/json': { schema: { type: 'object' } } },
            },
            304: { description: 'The If-None-Match tag is current' },
            ...refused,
          },
        },
      },
      '/gen': {
        get: {
          summary: 'Generate one task, or a whole quiz with count',
          description: [
            'Every task works out to its answer with whole numbers only, * and / before + and -.',
            'Without c the format follows the Accept header: text/plain with a higher q than JSON asks for the line SaMathCLI parses,',
            'anything else gets JSON. With a seed the answer is the same every time.',
          ].join(' '),
          parameters: [
            {
              name: 'c',
              in: 'query',
              description: 'true for the plain-text line "<task> <opt1>,<opt2>,<opt3>,<opt4> <answer>", one per task; anything else for JSON, false included. Without it the Accept header decides.',
              schema: { type: 'string' },
            },
            {
              name: 'length',
              in: 'query',
              description: `How many numbers each task has. Without it every task draws a length from ${Math.min(config.lengthFrom, config.lengthTo)} to ${Math.max(config.lengthFrom, config.lengthTo)}.`,
              schema: { type: 'integer', minimum: lengthMin, maximum: lengthMax },
            },
            {
              name: 'brackets',
              in: 'query',
              description: 'true asks for a group in brackets, as in (2+3)*4. false does not ask for one, but a task still has a bracket where the order of working needs it, as in 12-(5+3). never leaves out every group, as in 12-5-3; only a negative number keeps its own brackets, as in 7-(-5), and negatives=false takes those away.',
              schema: { type: 'string', enum: ['true', 'false', 'never'], default: String(config.brackets) },
            },
            {
              name: 'negatives',
              in: 'query',
              description: 'Allow a number below zero in a task or on the way to its answer. false is for a class that has not met them.',
              schema: { type: 'boolean', default: config.negatives },
            },
            {
              name: 'operators',
              in: 'query',
              description: `Which operators a task may use, separated by commas, for a class that has not met them all: add,subtract is for one that has not met multiplication. Without it ${config.operators ? config.operators.join(', ') : 'all four'}. Some combinations cannot be built, such as divide alone with brackets=never at 10 numbers or more, which is a 400, and at 8 or 9 numbers, where most requests get a 400.`,
              style: 'form',
              explode: false,
              schema: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: operatorNames }, default: operatorsDefault },
            },
            {
              name: 'max',
              in: 'query',
              description: `How far from zero any number may be: every number in the task and every step of working it out left to right. A small max is for a class that counts within 20 or 100. Without it, ${maxDefault}. Without answerMin and answerMax ${answersDefault}.`,
              schema: { type: 'integer', minimum: maxLeast, maximum: maxMost, default: maxDefault },
            },
            {
              name: 'count',
              in: 'query',
              description: `How many tasks. The answer is then a list, also for 1; without it the answer is one task. No task comes twice in a list unless a seed is given or the range has too few tasks to find a new one; then a repeat is served after at most ${redraws} redraws in all.`,
              schema: { type: 'integer', minimum: 1, maximum: countMax },
            },
            {
              name: 'answerMin',
              in: 'query',
              description: `The least answer a task may have, with answerMax, which has to come with it, at most ${answerSpan} more. Without them ${answersDefault}. The four options stay inside the range when it has four answers or more; a range narrower than four answers has them fall around the answer.`,
              schema: { type: 'integer', minimum: answerLeast, maximum: answerLimit },
            },
            {
              name: 'answerMax',
              in: 'query',
              description: 'The greatest answer a task may have. Every task draws its own answer from answerMin to answerMax, the ends included.',
              schema: { type: 'integer', minimum: answerLeast, maximum: answerLimit },
            },
            {
              name: 'seed',
              in: 'query',
              description: 'Makes the answer the same every time. Task i of a count is the task for seed + i, wrapping after the largest seed.',
              schema: { type: 'integer', minimum: 0, maximum: seedMax },
            },
            {
              name: 'working',
              in: 'query',
              description: 'true adds to each task of the JSON answer its working: the task, then the task after each operation, down to the answer. The plain-text line has no room for it, so with c=true or a text/plain Accept it is a 400.',
              schema: { type: 'boolean', default: false },
            },
          ],
          responses: {
            200: {
              description: 'The task, or a list of them with count',
              headers: {
                'Cache-Control': { description: `${cacheControl} with a seed; no-store without.`, schema: { type: 'string' } },
                ETag: { description: 'With a seed. A matching If-None-Match is answered with 304.', schema: { type: 'string' } },
              },
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { $ref: '#/components/schemas/Task' },
                      { type: 'array', items: { $ref: '#/components/schemas/Task' } },
                    ],
                  },
                },
                'text/plain': {
                  schema: { type: 'string', example: '2*1*10 16,20,18,19 20' },
                },
              },
            },
            304: { description: 'The If-None-Match tag of a seeded answer is current' },
            400: error('A parameter is wrong, misspelt or sent twice, or no task can be built from the parameters together; the message names each one and what was sent, or gives the reason the generator gave'),
            500: error('A task could not be generated'),
            ...refused,
          },
        },
      },
    },
    components: {
      schemas: {
        Task: {
          type: 'object',
          required: ['task', 'answer', 'quizOptions'],
          properties: {
            task: {
              type: 'array',
              description: 'The task in pieces; task.join("") is the text to show.',
              items: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
              example: [3, '*', 9, '*', 2, '/', '(', 4, '-', 1, ')'],
            },
            answer: { type: 'integer' },
            working: {
              type: 'array',
              description: 'Only with working=true: the task after each operation, from the task as it was given to the answer.',
              items: { type: 'string' },
            },
            quizOptions: {
              type: 'array',
              description: 'Four whole numbers, one of them the answer, in no particular order.',
              items: { type: 'integer' },
              minItems: 4,
              maxItems: 4,
            },
          },
        },
        Error: {
          type: 'object',
          required: ['error'],
          properties: { error: { type: 'string' } },
        },
      },
    },
  };
};
