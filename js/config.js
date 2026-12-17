// Site settings. Paste in your Supabase project's URL and its public key
// (Project Settings → API: the "anon" or "publishable" key). Both are designed
// to be public: the database's security rules decide what anyone can do.
// NEVER put the "service_role" / "secret" key here.
//
// Leave them empty to run the site in demo mode with made-up data.
export const config = {
  supabaseUrl: '',
  supabaseKey: '',
  leagueName: 'Tennis League' // shown before sign-in; after that the database's name is used
};
