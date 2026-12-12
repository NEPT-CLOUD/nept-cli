const express = require("express");
const { greet } = require("./lib/greet");

const app = express();
app.get("/", (_req, res) => res.send(greet(process.env.GREETING)));
app.listen(process.env.PORT || 3000, () => console.log("listening"));
