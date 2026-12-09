import React from 'react';
import { withStyles } from "@material-ui/core/styles";
import Button from "@material-ui/core/Button";
import styles from "./common-styles.js";
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import fromParse5 from 'hast-util-from-parse5';
import { parseFragment } from 'parse5'; 
import { animateScroll as scroll } from "react-scroll";
import { ThemeContext } from "../../config/config.js";
import { withResponsive } from '../../util/ResponsiveContext';
import 'katex/dist/katex.min.css';
import Spacer from "../Spacer";
import withTranslation from "../../util/withTranslation.js";

// Create a remark plugin for embedding a video
function remarkVideo() {

    return function (tree) {
        const nodesToTransform = []

        // Get nodes to transform
        visit(tree, 'paragraph', (node) => {
            // !video <link>
            if (node.children.length !== 2) {
                return;
            }

            // Check if node is valid for replacement
            const isValid =
                node.children[0].type === 'text' &&
                node.children[0].value === '!video ' &&
                node.children[1].type === 'link' &&
                !node.children[1].title &&
                node.children[1].children.length === 1 &&
                node.children[1].children[0].type === 'text' &&
                node.children[1].children[0].value === node.children[1].url;
            if (!isValid) {
                return;
            }

            // Validate URL
            let url = undefined;
            try {
                url = new URL(node.children[1].url.startsWith('http') ? node.children[1].url : `https://${node.children[1].url}`).toString();
            } catch(error) {
                return;
            }

            // Track nodes
            nodesToTransform.push({parent: node, url: url});
        });

        nodesToTransform.forEach(({parent, url}) => {
            // Get HTML
            const html = `<iframe width="560" height="315" src="${url}" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>`;
            const element = fromParse5(parseFragment(html)).children[0]

            // Set parent node data
            parent.data = {
                hChildren: element.children,
                hName: element.tagName,
                hProperties: element.properties
            }
        });
    }
}

class PageProblem extends React.Component {
    static contextType = ThemeContext;

    constructor(props, context) {
        super(props);

        this.bktParams = context.bktParams;
    }

    getOerLicense = () => {
        const { lesson, problem } = this.props;
        var oerArray, licenseArray;
        var oerLink, oerName;
        var licenseLink, licenseName;
        try {
            if (problem.oer != null && problem.oer.includes(" <")) {
                oerArray = problem.oer.split(" <");
            } else if (lesson.courseOER != null && lesson.courseOER.includes(" ")) {
                oerArray = lesson.courseOER.split(" <");
            } else {
                oerArray = ["", ""];
            }
        } catch(error) {
            oerArray = ["", ""];
        }

        oerLink = oerArray[0];
        oerName = oerArray[1].substring(0, oerArray[1].length - 1);

        try {
            if (problem.license != null && problem.license.includes(" ")) {
                licenseArray = problem.license.split(" <");
            } else if (
                lesson.courseLicense != null &&
                lesson.courseLicense.includes(" ")
            ) {
                licenseArray = lesson.courseLicense.split(" <");
            } else {
                licenseArray = ["", ""];
            }
        } catch(error) {
            licenseArray = ["", ""];
        }
        licenseLink = licenseArray[0];
        licenseName = licenseArray[1].substring(0, licenseArray[1].length - 1);
        return [oerLink, oerName, licenseLink, licenseName];
    };

    clickNextProblem = async () => {
        scroll.scrollToTop({ duration: 900, smooth: true });

        this.bktParams[`page-generated-${this.props.lesson.id}`].probMastery = 1
        await this.props.problemComplete(this.context);
    };

    render() {
        const { translate } = this.props;
        const { problem, classes } = this.props;
        const [oerLink, oerName, licenseLink, licenseName] =
            this.getOerLicense();

        return (
            <>
                <ReactMarkdown
                    remarkPlugins={[remarkMath, remarkGfm, remarkVideo]}
                    rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: 'ignore' }]]}
                >
                    {problem.page}
                </ReactMarkdown>
                {
                    this.context.debug ? <></>
                    : <>
                        <Spacer height={16} />
                        <Button
                            className={classes.button} 
                            style={{ width: "100%" }}
                            size="small"
                            onClick={this.clickNextProblem}
                        >
                            {translate('problem.NextProblem')}
                        </Button>
                    </>
                }
                <Spacer height={16} />
                <footer>
                    <div
                        style={{
                            display: "flex",
                            flexDirection: "row",
                            alignItems: "center",
                        }}
                    >
                        <div style={{ marginLeft: 20, fontSize: 12 }}>
                            {licenseName !== "" && licenseLink !== "" ? (
                                <div>
                                    "{problem.title}" {translate('problem.Derivative')}&nbsp;
                                    <a
                                        href={oerLink}
                                        target="_blank"
                                        rel="noreferrer"
                                    >
                                        "{oerName}"
                                    </a>
                                    {translate('problem.Used')}&nbsp;
                                    <a
                                        href={licenseLink}
                                        target="_blank"
                                        rel="noreferrer"
                                    >
                                        {licenseName}
                                    </a>
                                </div>
                            ) : (
                                <div>
                                {oerName !== "" && oerLink !== "" ? (
                                <div>
                                    "{problem.title}" {translate('problem.Derivative')}&nbsp;
                                    <a
                                        href={oerLink}
                                        target="_blank"
                                        rel="noreferrer"
                                    >
                                        "{oerName}"
                                    </a>
                                </div>
                            ) : (
                                <></>
                            )}
                            </div>
                            )}
                        </div>
                    </div>
                </footer>
            </>
        );
    }
}

export default withTranslation(withStyles(styles)(withResponsive(PageProblem)));
