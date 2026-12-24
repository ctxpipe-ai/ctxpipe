<?php

// The Composer autoloader of the fixture, with no third-party package. The
// ClassLoader class is the one that scip-php loads for itself.
$loader = new \Composer\Autoload\ClassLoader(dirname(__DIR__) . '/vendor');
$loader->addPsr4('Fixture\\', dirname(__DIR__) . '/src');
$loader->register(true);

return $loader;
