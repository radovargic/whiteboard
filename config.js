'use strict';
// Prihlásenie cez Google. ID klienta je verejný údaj, tajný kľúč (client secret) sem nepatrí.
// Kým je prázdne, synchronizácia cez Google Drive sa vo webe vôbec neponúka.
const GOOGLE = {
  client: '601940258470-8ohabknmal9r987b6vthrk5tn4984elj.apps.googleusercontent.com',
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  api: 'https://www.googleapis.com',
};
