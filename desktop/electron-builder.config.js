// The build settings live in package.json. Signing is added here only when the
// Azure values are set, so a local build without them stays unsigned.
const pkg = require('./package.json');

const account = process.env.AZURE_SIGNING_ACCOUNT;
const profile = process.env.AZURE_SIGNING_PROFILE;
const publisher = process.env.AZURE_SIGNING_PUBLISHER;
const endpoint = process.env.AZURE_SIGNING_ENDPOINT || 'https://eus.codesigning.azure.net';

const config = {
  ...pkg.build,
  win: { ...pkg.build.win },
};

if (account || profile || publisher) {
  if (!account || !profile || !publisher) {
    throw new Error(
      'Set AZURE_SIGNING_ACCOUNT, AZURE_SIGNING_PROFILE and AZURE_SIGNING_PUBLISHER together.',
    );
  }
  config.win.azureSignOptions = {
    publisherName: publisher,
    endpoint,
    codeSigningAccountName: account,
    certificateProfileName: profile,
  };
}

module.exports = config;
