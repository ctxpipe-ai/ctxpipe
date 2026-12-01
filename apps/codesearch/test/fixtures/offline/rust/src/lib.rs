use serde::Serialize;

/// A greeting.
#[derive(Serialize)]
pub struct Greeting { pub text: String }

pub fn greet() -> Greeting { Greeting { text: "hi".into() } }
