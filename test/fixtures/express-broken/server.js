const express = require("express");
const users = require("./Routes/users");

const app = express();
app.use("/users", users);
app.listen(8080, "localhost");
