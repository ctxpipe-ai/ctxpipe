import 'package:path/path.dart' as p;

/// A greeting.
String greet(String name) => 'hi ' + p.join(name, 'x');
