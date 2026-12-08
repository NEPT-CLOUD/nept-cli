import { Command } from "commander";

const program = new Command();

program
  .name("nept-cli")
  .description("A simple CLI tool")
  .version("1.0.0")
  .option("-n, --name <name>", "Specify your name")
  .action((options) => {
    const name = options.name || "World";
    console.log(`Hello, ${name}!`);
  })
  .parse(process.argv)



program.command("greet")
  .description("Greet a user")
  .option("-n, --name <name>", "Specify the name to greet")
  .action((options) => {
    const name = options.name || "World";
    console.log(`Greetings, ${name}!`);
  }).parse();

