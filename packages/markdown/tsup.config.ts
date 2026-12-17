import { baseLibraryConfig, createLocalOnlyDtsPaths } from '../../tools/build/tsup.base.config.ts';

const config = baseLibraryConfig('@memoflow/markdown');

export default {
  ...config,
  entry: ['src/index.ts'],
  external: [
    ...(config.external ?? []),
    'mdast-util-from-markdown',
    'mdast-util-frontmatter',
    'micromark-extension-frontmatter',
  ],
  dts: createLocalOnlyDtsPaths(),
};
