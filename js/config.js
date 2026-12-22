// Site settings. Paste in the web app URL from the league spreadsheet's Apps
// Script (Deploy > Manage deployments > Web app URL, ending in /exec).
// The URL is safe to publish: the script checks every request itself.
//
// Leave it empty to run the site in demo mode with made-up data.
export const config = {
  appsScriptUrl: '',
  leagueName: 'Tennis League' // shown before sign-in; after that the spreadsheet's name is used
};
