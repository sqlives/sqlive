module.exports = {
  presets: ['module:@react-native/babel-preset'],
  // The preset runs Flow's type stripping on every file, and it rejects the `declare` fields in
  // sqlive's TypeScript sources. Stripping TypeScript first, with those fields allowed, leaves Flow
  // nothing to object to. (A published sqlive is compiled JavaScript and needs none of this.)
  overrides: [
    {
      test: /\.ts$/,
      plugins: [['@babel/plugin-transform-typescript', { allowDeclareFields: true, allowNamespaces: true }]],
    },
    {
      test: /\.tsx$/,
      plugins: [
        ['@babel/plugin-transform-typescript', { allowDeclareFields: true, allowNamespaces: true, isTSX: true }],
      ],
    },
  ],
};
