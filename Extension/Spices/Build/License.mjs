export const licenseURL = new URL("../../../LICENSE", import.meta.url);

export function licenseBanner(license) {
  return `/*!
Beautiful Lyrics Reborn — license for yeahnangua's original contributions only.
Other contributors and upstream licenses: https://github.com/yeahnangua/beautiful-lyrics-reborn/blob/main/NOTICE.md

${license.replaceAll("*/", "* /")}*/
`;
}
