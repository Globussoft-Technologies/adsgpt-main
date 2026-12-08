const router = require('express').Router();
const { authenticateUsername } = require('../../controllers/auth/authController');
const { createUsernameLogin } = require('../../services/usernameLogin');

router.get('/:encodedUsername', createUsernameLogin(username => authenticateUsername(username)));
module.exports = router;
