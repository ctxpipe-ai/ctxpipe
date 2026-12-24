from fixture.greeter import Greeter


def main() -> str:
    return Greeter().greet("world")
