// Site settings. Paste in the web app URL from the league spreadsheet's Apps
// Script (Deploy > Manage deployments > Web app URL, ending in /exec).
// The URL is safe to publish: the script checks every request itself.
//
// Leave it empty to run the site in demo mode with made-up data.
export const config = {
  appsScriptUrl: 'https://script.google.com/macros/s/AKfycbza4-Nk6-QFdtCjBo7PXzluv1-4MHeM7OJ1wYV6_y_WVSXQLTksDligh80WUJweJEmY/exec',
  leagueName: 'Sutton Coldfield Padel Box League' // shown before sign-in; after that the spreadsheet's name is used
};
