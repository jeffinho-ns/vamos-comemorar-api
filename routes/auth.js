'use strict';

const express = require("express");
const jwt = require("jsonwebtoken");
const router = express.Router();
const pool = require("../config/database");
const passport = require("passport");
const { buildTokenPayload } = require("../tenancy/jwtClaims");
const { getJwtSecret } = require("../security/jwtSecret");
const { verifyGoogleIdToken, createSocialRouter } = require("../security/socialLogin");

require("../middleware/passport");

const generateToken = async (user) => {
  const payload = await buildTokenPayload(pool, {
    id: user.id,
    email: user.email,
    role: user.role || "Cliente",
    is_super_admin: user.is_super_admin,
  });
  if (user.nome || user.name) {
    payload.nome = user.nome || user.name;
  }
  return jwt.sign(payload, getJwtSecret(), { expiresIn: "7d" });
};

// Rota para iniciar login com Google

router.get("/google", passport.authenticate("google", { scope: ["profile", "email"] }));

router.get(
  "/google/callback",
  passport.authenticate("google", { session: false, failureRedirect: "/login" }),
  async (req, res) => {
    try {
      const token = await generateToken(req.user);
      res.redirect(
        `https://vamos-comemorar-mobile.vercel.app/social-auth?token=${token}&userId=${req.user.id}`
      );
    } catch (err) {
      console.error("Erro ao gerar token Google:", err);
      res.redirect("/login");
    }
  }
);


// O aplicativo envia o idToken em POST /auth/google.
// O e-mail do corpo não abre sessão.
router.use(createSocialRouter({ pool, verifyIdToken: verifyGoogleIdToken }));

module.exports = router;
