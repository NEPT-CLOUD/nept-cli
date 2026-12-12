import os
from flask import Flask

app = Flask(__name__)

@app.get("/")
def home():
    return os.environ.get("WELCOME", "hi")

if __name__ == "__main__":
    app.run(debug=True)
