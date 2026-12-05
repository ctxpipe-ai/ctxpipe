Since the upgrade to log4j 2.25.3, a JobManager or TaskManager started with the default conf/log4j.properties sometimes rolls its log file about half a second after startup. The startup section (JVM options, configuration, Kerberos login) then sits in jobmanager.log.1, and jobmanager.log starts at "Trying to start actor system".

The first logger of a class in the RPC system's submodule classloader creates a second LoggerContext, which runs OnStartupTriggeringPolicy again on the open file. Since 2.25.2 log4j rounds the file's creation time to the second, so a file created in the first half of the JVM's start second looks older than the JVM and is rolled. Locally that happened in 31 of 100 starts with 2.25.2 and 0 of 100 with 2.25.1, and not with log4j2.contextSelector=org.apache.logging.log4j.core.selector.BasicContextSelector.

This is the cause of a flaky Kerberos keytab test in the YARN tests. DynamicParameterITCase shows the same symptom. Why was the log4j upgrade made, and which later test failures and fixes came out of this startup log rolling?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
