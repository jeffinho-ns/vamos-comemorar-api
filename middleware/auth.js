require('dotenv').config();
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../security/jwtSecret');

function auth(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        console.log(`❌ Tentativa de acesso sem token: ${req.method} ${req.path} - IP: ${req.ip}`);
        return res.status(403).json({ 
            message: 'Token é necessário',
            error: 'MISSING_TOKEN'
        });
    }

    let secret;
    try {
        secret = getJwtSecret();
    } catch (_) {
        return res.status(503).json({
            message: 'Autenticação indisponível',
            error: 'JWT_CONFIG_UNSAFE',
        });
    }

    jwt.verify(token, secret, (err, user) => {
        if (err) {
            console.error(`❌ Token inválido para ${req.method} ${req.path}:`, err.message);
            return res.status(403).json({ 
                message: 'Token inválido ou expirado',
                error: 'INVALID_TOKEN'
            });
        }

        if (user && user.token_use === 'commercial_portal') {
            return res.status(403).json({
                message: 'Token inválido ou expirado',
                error: 'INVALID_TOKEN',
            });
        }
        req.user = user;
        next();
    });
}

module.exports = auth;
