/*
 * Réglages par défaut de Zéro Blabla Cuisine, communs à tous ceux qui ouvrent l'appli.
 * ⚠️ Ce fichier est public (n'importe qui peut le lire) : n'y mettez jamais de clé d'API.
 * L'adresse du relais n'est ni affichée ni modifiable dans l'appli : elle se change uniquement ici.
 */
window.ZBC_CONFIG = {
  // Adresse du relais Let Us Cook (PHP, sur le serveur letusgeek ; remplace l'ancien relais Cloudflare)
  WORKER_URL: "https://letuscook.letusgeek.com/relais",

  // Code d'accès du relais. Laissez "" s'il n'y a pas de code d'accès (access_code) dans config.php du relais.
  // S'il est rempli ici, il devient visible de tous : ce n'est plus vraiment un secret.
  ACCESS_CODE: "",
};
