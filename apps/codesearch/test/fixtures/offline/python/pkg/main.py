import requests


def greet(name: str) -> str:
    """A greeting."""
    return "hi " + name + requests.__name__
