package main

import "github.com/google/uuid"

// Greet returns a greeting.
func Greet() string { return "hi " + uuid.NewString() }

func main() { println(Greet()) }
