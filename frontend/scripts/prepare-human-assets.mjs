import { copyFile, mkdir, readdir } from 'node:fs/promises';

const human = new URL('../node_modules/@vladmandic/human/', import.meta.url);
const models = new URL('../public/human-models/', import.meta.url);
const licenses = new URL('../public/licenses/', import.meta.url);
const modelNotices = new URL('../licenses/', import.meta.url);

await Promise.all([mkdir(models, { recursive: true }), mkdir(licenses, { recursive: true })]);

await Promise.all([
  ...['blazeface', 'facemesh', 'emotion'].flatMap((model) =>
    ['json', 'bin'].map((extension) => {
      const filename = `${model}.${extension}`;
      return copyFile(new URL(`models/${filename}`, human), new URL(filename, models));
    })),
  copyFile(new URL('LICENSE', human), new URL('human-MIT.txt', licenses)),
  copyFile(new URL('../LICENSE', import.meta.url), new URL('project-MIT.txt', licenses)),
  ...(await readdir(modelNotices)).map((filename) =>
    copyFile(new URL(filename, modelNotices), new URL(filename, licenses))),
]);
