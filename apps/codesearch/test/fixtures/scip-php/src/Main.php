<?php

namespace Fixture;

final class Main
{
    public function run(): string
    {
        return (new Greeter())->greet("main");
    }
}
