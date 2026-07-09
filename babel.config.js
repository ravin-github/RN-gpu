module.exports = (api) => {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    // react-native-worklets/plugin (Reanimated 4) MUST be listed last.
    plugins: ['unplugin-typegpu/babel', 'react-native-worklets/plugin'],
  };
};
